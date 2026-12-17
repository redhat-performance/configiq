#!/usr/bin/env bash
# A static bundle is either served or it is not: no gateway, no credentials,
# nothing to configure at runtime. This proves a built image serves it inside
# the memory budget the chart gives it by default, and from a process count
# that is a property of the image rather than of the host it lands on.
#
# Both the release workflow and pull-request CI run this, so the image and the
# chart's defaults cannot drift apart unnoticed: on a 160-core node the stock
# configuration forked 160 workers, ran to ~150MiB against a 128Mi default, and
# was killed before it served a file.
#
# The engine defaults to `docker`; set CONTAINER_ENGINE=podman to run it against
# a local podman (rootless, or the machine behind Podman Desktop). The port is
# published on the loopback rather than using the host network, so the same
# script works on a laptop and on a runner.
#
# Usage: [CONTAINER_ENGINE=podman] smoke-image.sh <image>
set -euo pipefail

image="${1:?usage: smoke-image.sh <image>}"
engine="${CONTAINER_ENGINE:-docker}"
name="smoke-plugin-$$"
chart="$(dirname "$0")/../chart/values.yaml"

limit="$(awk '/^resources:/{f=1} f&&/^  limits:/{l=1} l&&/memory:/{print $2; exit}' "$chart")"
case "$limit" in
  *Mi) limit="${limit%Mi}m" ;;
  *) echo "::error::the chart's memory limit '$limit' is not in Mi"; exit 1 ;;
esac

cleanup() { "$engine" rm --force "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "starting $image with the chart's ${limit} limit on $(nproc) core(s)"
"$engine" run --detach --name "$name" --publish 127.0.0.1::8080 --memory "$limit" "$image" >/dev/null

published="$("$engine" port "$name" 8080/tcp | head -n1)"
base="http://127.0.0.1:${published##*:}"

for attempt in $(seq 1 30); do
  if ! "$engine" inspect --format '{{.State.Running}}' "$name" 2>/dev/null | grep -q true; then
    echo "::error::${image} exited before serving remoteEntry.js"
    "$engine" logs "$name" || true
    exit 1
  fi
  if curl --fail --silent --show-error --max-time 5 \
      "${base}/remoteEntry.js" >/dev/null; then
    echo "${image} served remoteEntry.js after ${attempt} attempt(s)"
    break
  fi
  if [ "$attempt" -eq 30 ]; then
    echo "::error::${image} never served remoteEntry.js"
    "$engine" logs "$name" || true
    exit 1
  fi
  sleep 2
done

"$engine" exec "$name" sh -c 'grep -qx "worker_processes 2;" /etc/nginx/nginx.conf'
# A failed count is a failure: the container just served a request, so it is
# either running nginx or something is wrong enough to stop the release.
if ! running="$("$engine" exec "$name" sh -c 'ps -eo comm | grep -cx nginx')"; then
  echo "::error::could not count nginx processes in ${image}"
  "$engine" logs "$name" || true
  exit 1
fi
echo "serving with ${running} nginx process(es)"
if [ "$running" -gt 3 ]; then
  echo "::error::the image spawns one worker per core (${running} nginx processes)"
  exit 1
fi

# The Dashboard caches the bundle it proxies, so each chunk is named for its
# contents: a numbered or unhashed file could be served from a cache next to a
# different build. `remoteEntry.js` is the one fixed name, because the
# registration looks it up by name and a dashboard start fetches it fresh.
names="$("$engine" exec "$name" sh -c 'cd /opt/app-root/src && ls -1 *.js')"
while read -r file; do
  [ -n "$file" ] || continue
  [ "$file" = "remoteEntry.js" ] && continue
  if ! printf '%s' "$file" | grep -qE '^[A-Za-z0-9_.-]+\.[0-9a-f]{8,}\.js$'; then
    echo "::error::the bundle serves '${file}', which is not named for its contents"
    exit 1
  fi
done <<< "$names"
echo "chunks: $(printf '%s' "$names" | tr '\n' ' ')"

# One image serves every deployment, so nothing in it may name a site: the
# chart mounts `site.json` and the page reads it per load. Both halves are
# checked here — absent from the image, and served uncached once mounted —
# because a cached copy would keep an open console on a site the install has
# moved off.
status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 5 \
  "${base}/site.json")"
if [ "$status" != 404 ]; then
  echo "::error::the image serves /site.json (status ${status}); it must carry no site"
  exit 1
fi

staged="$(mktemp -d)"
trap 'rm -rf "$staged"; cleanup' EXIT
printf '{"url":"https://configiq.example"}\n' > "$staged/site.json"
"$engine" cp "$staged/site.json" "$name:/opt/app-root/src/site.json" >/dev/null
if ! curl --fail --silent --show-error --max-time 5 \
    "${base}/site.json" | grep -q 'configiq.example'; then
  echo "::error::a mounted site.json was not served"
  "$engine" logs "$name" || true
  exit 1
fi
if ! curl --silent --dump-header - --output /dev/null --max-time 5 \
    "${base}/site.json" | grep -qi '^cache-control:.*no-store'; then
  echo "::error::a mounted site.json is served cacheable; a page load could reuse a stale site"
  exit 1
fi
echo "site.json is absent from the image and served uncached when mounted"
