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
# Usage: smoke-image.sh <image>
set -euo pipefail

image="${1:?usage: smoke-image.sh <image>}"
name="smoke-plugin-$$"
chart="$(dirname "$0")/../chart/values.yaml"

limit="$(awk '/^resources:/{f=1} f&&/^  limits:/{l=1} l&&/memory:/{print $2; exit}' "$chart")"
case "$limit" in
  *Mi) limit="${limit%Mi}m" ;;
  *) echo "::error::the chart's memory limit '$limit' is not in Mi"; exit 1 ;;
esac

cleanup() { docker rm --force "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "starting $image with the chart's ${limit} limit on $(nproc) core(s)"
docker run --detach --name "$name" --network host --memory "$limit" "$image" >/dev/null

for attempt in $(seq 1 30); do
  if ! docker inspect --format '{{.State.Running}}' "$name" 2>/dev/null | grep -q true; then
    echo "::error::${image} exited before serving remoteEntry.js"
    docker logs "$name" || true
    exit 1
  fi
  if curl --fail --silent --show-error --max-time 5 \
      http://127.0.0.1:8080/remoteEntry.js >/dev/null; then
    echo "${image} served remoteEntry.js after ${attempt} attempt(s)"
    break
  fi
  if [ "$attempt" -eq 30 ]; then
    echo "::error::${image} never served remoteEntry.js"
    docker logs "$name" || true
    exit 1
  fi
  sleep 2
done

docker exec "$name" sh -c 'grep -qx "worker_processes 2;" /etc/nginx/nginx.conf'
# A failed count is a failure: the container just served a request, so it is
# either running nginx or something is wrong enough to stop the release.
if ! running="$(docker exec "$name" sh -c 'ps -eo comm | grep -cx nginx')"; then
  echo "::error::could not count nginx processes in ${image}"
  docker logs "$name" || true
  exit 1
fi
echo "serving with ${running} nginx process(es)"
if [ "$running" -gt 3 ]; then
  echo "::error::the image spawns one worker per core (${running} nginx processes)"
  exit 1
fi
