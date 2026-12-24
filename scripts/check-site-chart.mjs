// Assert the site chart renders the names, probes and service endpoints it
// documents.
//
// `helm lint` checks the chart's shape, not its output. These invariants are
// the ones a chart edit can quietly break and only a cluster would report:
// every workload keeps its suffix at the 63-character name limit, the probes
// outlast the health handler's five-second upstream budget, and an install
// without a service does not point at one it never rendered.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const chart = readFileSync('deploy/chart/Chart.yaml', 'utf8')
const appVersion = /^appVersion: "(.+)"$/m.exec(chart)?.[1]
assert.ok(appVersion, 'Chart.yaml must state an appVersion')

function render(args = []) {
  return execFileSync(
    'helm',
    ['template', 'configiq', 'deploy/chart', ...args],
    { encoding: 'utf8' },
  )
}

/** The NOTES block, which only a real (dry-run) install prints. */
function notes(args = []) {
  const output = execFileSync(
    'helm',
    ['install', 'configiq', 'deploy/chart', '--dry-run', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const start = output.indexOf('NOTES:')
  return start === -1 ? output : output.slice(start)
}

function objects(text, kind) {
  return text.split(/\n---\n/).filter(part =>
    new RegExp(`^kind: ${kind}$`, 'm').test(part))
}

function names(text, kind) {
  return objects(text, kind)
    .map(part => /^metadata:\n  name: (.+)$/m.exec(part)?.[1])
    .filter(Boolean)
}

/** A container environment value, as YAML renders it. */
function envValue(text, name) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.trim() === `- name: ${name}`)
  assert.notEqual(start, -1, `the container must declare ${name}`)
  for (const line of lines.slice(start + 1, start + 8)) {
    const value = /^\s*value: (.*)$/.exec(line)
    if (value) return value[1]
  }
  throw new Error(`${name} has no value or explicit empty value`)
}

const defaults = render()
assert.deepEqual(
  names(defaults, 'Deployment').sort(),
  ['configiq-aicostings', 'configiq-aimanifests', 'configiq-aisimulators', 'configiq-site', 'configiq-valkey'],
)
assert.deepEqual(
  names(defaults, 'Service').sort(),
  ['configiq-aicostings', 'configiq-aimanifests', 'configiq-aisimulators', 'configiq-site', 'configiq-valkey'],
)

// The default images are released tags, not moving ones, except for the
// third-party store which has no release of its own in this repository.
assert.match(defaults, new RegExp(
  `image: ghcr\\.io/redhat-performance/configiq:${appVersion.replaceAll('.', '\\.')}$`, 'm'))
assert.match(defaults, new RegExp(
  `image: ghcr\\.io/redhat-performance/aisimulators:${appVersion.replaceAll('.', '\\.')}$`, 'm'))
assert.match(defaults, new RegExp(
  `image: ghcr\\.io/redhat-performance/aicostings:${appVersion.replaceAll('.', '\\.')}$`, 'm'))
assert.match(defaults, new RegExp(
  `image: ghcr\\.io/redhat-performance/aimanifests:${appVersion.replaceAll('.', '\\.')}$`, 'm'))
assert.match(defaults, /image: registry\.redhat\.io\/rhel9\/valkey-8:8$/m)

// The health handler budgets five seconds for AISimulators before it answers,
// so both probes need a timeout above that budget.
assert.equal(defaults.match(/path: \/api\/health/g)?.length, 2)
assert.equal(defaults.match(/timeoutSeconds: 10/g)?.length, 2)

assert.equal(envValue(defaults, 'AISIMULATORS_GATEWAY_URL'), '"http://configiq-aisimulators:7860"')
assert.equal(envValue(defaults, 'AICOSTINGS_GATEWAY_URL'), '"http://configiq-aicostings:8080"')
assert.equal(envValue(defaults, 'AIMANIFESTS_GATEWAY_URL'), '"http://configiq-aimanifests:8080"')

// aicostings connects to its store at start-up, so the default must point at
// the Service this release renders.
assert.equal(envValue(defaults, 'VALKEY_URL'), '"valkey://configiq-valkey:6379/0"')

// The scrape mode is forwarded verbatim, and only its three known values render:
// the pod refuses anything else at start-up, and a refused render says so while
// the values are still at hand.
assert.equal(envValue(defaults, 'SCRAPING_MODE'), '"all"')
assert.equal(
  envValue(render(['--set', 'aicostings.scrapers=curated']), 'SCRAPING_MODE'),
  '"curated"',
)
assert.throws(
  () => render(['--set', 'aicostings.scrapers=offline']),
  /aicostings\.scrapers="offline" is not all, curated or none/,
)

// A maximum-length fullname still carries each suffix, so every workload and
// its Service stay distinct names.
const long = render(['--set', `fullnameOverride=${'a'.repeat(63)}`])
for (const kind of ['Deployment', 'Service']) {
  const rendered = names(long, kind)
  assert.equal(rendered.length, 5, `${kind} names: ${rendered.join(', ')}`)
  assert.equal(new Set(rendered).size, 5, `${kind} names collide: ${rendered.join(', ')}`)
  assert.ok(rendered.every(name => name.length <= 63), rendered.join(', '))
  for (const suffix of ['-site', '-aisimulators', '-aimanifests', '-aicostings', '-valkey']) {
    assert.equal(
      rendered.filter(name => name.endsWith(suffix)).length,
      1,
      `${suffix}: ${rendered.join(', ')}`,
    )
  }
}

// Without a rendered service and without an explicit URL, the site must not be
// pointed at a Service name that does not exist.
const absent = render([
  '--set', 'aisimulators.enabled=false',
  '--set', 'aicostings.enabled=false',
  '--set', 'aimanifests.enabled=false',
])
assert.deepEqual(names(absent, 'Deployment'), ['configiq-site'])
assert.equal(envValue(absent, 'AISIMULATORS_GATEWAY_URL'), '""')

const shared = render([
  '--set', 'aisimulators.enabled=false',
  '--set', 'site.aisimulatorsUrl=https://sizing.example',
  '--set', 'aicostings.enabled=false',
  '--set', 'aimanifests.enabled=false',
])
assert.deepEqual(names(shared, 'Deployment'), ['configiq-site'])
assert.equal(envValue(shared, 'AISIMULATORS_GATEWAY_URL'), '"https://sizing.example"')

// A configured URL wins even when the chart also renders its own Service.
const overridden = render([
  '--set', 'site.aisimulatorsUrl=https://shared.example',
  '--set', 'site.costingsUrl=https://prices.example',
  '--set', 'site.aimanifestsUrl=https://manifests.example',
])
assert.deepEqual(
  names(overridden, 'Deployment').sort(),
  ['configiq-aicostings', 'configiq-aimanifests', 'configiq-aisimulators', 'configiq-site', 'configiq-valkey'],
)
assert.equal(envValue(overridden, 'AISIMULATORS_GATEWAY_URL'), '"https://shared.example"')
assert.equal(envValue(overridden, 'AICOSTINGS_GATEWAY_URL'), '"https://prices.example"')
assert.equal(envValue(overridden, 'AIMANIFESTS_GATEWAY_URL'), '"https://manifests.example"')

// The store moves with its only client: a shared pricing service runs neither,
// an external URL replaces the bundled Service even while valkey.enabled is
// left at its default, and a Secret carries the URL when there is no plain one.
const externalStore = render([
  '--set', 'valkey.enabled=false',
  '--set', 'aicostings.valkeyUrl=valkey://cache.example:6379/0',
])
assert.deepEqual(
  names(externalStore, 'Deployment').sort(),
  ['configiq-aicostings', 'configiq-aimanifests', 'configiq-aisimulators', 'configiq-site'],
)
assert.equal(envValue(externalStore, 'VALKEY_URL'), '"valkey://cache.example:6379/0"')
assert.throws(
  () => render(['--set', 'valkey.enabled=false']),
  /aicostings needs a store/,
)

const urlReplacesStore = render([
  '--set', 'aicostings.valkeyUrl=valkey://cache.example:6379/0',
])
assert.deepEqual(
  names(urlReplacesStore, 'Deployment').sort(),
  ['configiq-aicostings', 'configiq-aimanifests', 'configiq-aisimulators', 'configiq-site'],
)

// A credential-bearing URL belongs in a Secret. It is referenced by key, not
// imported, because the bundled URL would shadow an envFrom entry.
const secretStore = render([
  '--set', 'valkey.enabled=false',
  '--set', 'aicostings.existingSecret=store-url',
])
assert.deepEqual(
  names(secretStore, 'Deployment').sort(),
  ['configiq-aicostings', 'configiq-aimanifests', 'configiq-aisimulators', 'configiq-site'],
)
assert.match(secretStore, /name: VALKEY_URL\n[\s\S]*?secretKeyRef:\n\s+name: store-url\n\s+key: VALKEY_URL/)
assert.doesNotMatch(secretStore, /initContainers:/)

// The notes name the store that is actually used, and never print its URL.
assert.match(notes(['--set', 'aicostings.valkeyUrl=valkey://u:p@cache.example:6379/0']),
  /external Valkey named by aicostings\.valkeyUrl/)
assert.doesNotMatch(notes(['--set', 'aicostings.valkeyUrl=valkey://u:p@cache.example:6379/0']),
  /cache\.example/)
assert.match(notes(['--set', 'valkey.enabled=false', '--set', 'aicostings.existingSecret=store-url']),
  /VALKEY_URL key of Secret store-url/)

// With no rendered service and no URL, the gateway variable is omitted so a
// Secret imported by site.existingSecret can still supply it.
assert.doesNotMatch(absent, /- name: AICOSTINGS_GATEWAY_URL/)
assert.doesNotMatch(
  render(['--set', 'aicostings.enabled=false', '--set', 'site.existingSecret=site-keys']),
  /- name: AICOSTINGS_GATEWAY_URL/,
)

// The render service is read-only. It holds no token, the chart creates no
// RBAC for it, and its root filesystem is read-only with only /tmp writable, so
// a compromise of the renderer cannot reach a cluster or change its own image.
const manifests = objects(defaults, 'Deployment')
  .find(part => /app\.kubernetes\.io\/component: aimanifests/.test(part))
assert.ok(manifests, 'the chart must render the deployment service')
assert.match(manifests, /automountServiceAccountToken: false/)
assert.match(manifests, /readOnlyRootFilesystem: true/)
assert.match(manifests, /path: \/health/)
for (const kind of ['ServiceAccount', 'Role', 'RoleBinding', 'ClusterRole', 'ClusterRoleBinding']) {
  assert.deepEqual(names(defaults, kind), [], `the chart must create no ${kind}`)
}

// Without a render service and without a URL the site reports none, and an
// install is never pointed at the simulator service instead.
assert.doesNotMatch(absent, /- name: AIMANIFESTS_GATEWAY_URL/)
assert.doesNotMatch(
  render(['--set', 'aimanifests.enabled=false', '--set', 'site.existingSecret=site-keys']),
  /- name: AIMANIFESTS_GATEWAY_URL/,
)
assert.doesNotMatch(defaults, /AISIMULATORS_GATEWAY_URL[\s\S]{0,80}aimanifests/)

// A release created before the deployment service existed has no aimanifests
// block, and --reuse-values does not adopt new defaults. Say what works.
assert.throws(
  () => render(['--set', 'aimanifests=null']),
  /--reset-then-reuse-values/,
)

// The store's entrypoint execs the arguments it is given, so the first one must
// name the server; and a passwordless listener needs the interface and the
// exposure guard stated explicitly or it accepts nothing but loopback.
const valkey = objects(defaults, 'Deployment')
  .find(part => /app\.kubernetes\.io\/component: valkey/.test(part))
assert.ok(valkey, 'the chart must render the store Deployment')
assert.match(valkey, /args:\n\s+- valkey-server\n/m)
assert.match(valkey, /- --protected-mode\n\s+- "no"/m)

// aicostings exits when its store is unreachable, so a fresh install must wait
// for the bundled one instead of crash-looping while it starts.
assert.match(defaults, /initContainers:\n\s+- name: wait-for-valkey/m)
assert.match(defaults, /grep -q PONG/)
assert.doesNotMatch(externalStore, /initContainers:/)

// The released default through v0.5.2 hardcodes the public Hub, so a mirror set
// with that image must be reported rather than silently ignored. A pinned image
// is assumed to be new enough to read it.
assert.match(notes(['--set', 'site.hfBaseUrl=https://hub.example']),
  /site\.hfBaseUrl is set, but the chart's default image/)
assert.doesNotMatch(
  notes(['--set', 'site.hfBaseUrl=https://hub.example', '--set', 'image.tag=dev']),
  /site\.hfBaseUrl is set, but the chart's default image/,
)

// The router must outlast the site's own AISimulators timeout, or a long
// Pareto sweep dies at the router as a bare 504 instead of returning the app's
// JSON timeout.
assert.match(defaults, /haproxy\.router\.openshift\.io\/timeout: "120s"/m)
assert.doesNotMatch(
  render(['--set', 'route.timeout=']),
  /haproxy\.router\.openshift\.io\/timeout/,
)
assert.match(
  render(['--set-json', 'route.annotations={"haproxy.router.openshift.io/timeout":"300s"}']),
  /haproxy\.router\.openshift\.io\/timeout: "?300s"?/,
)

// A sweep admits simulator workers only while the sizing workload's memory
// budget lasts: at 2Gi it answers 200 with nothing evaluated. Keep a default
// above that floor, and keep the value overridable. Read the limit from the
// sizing Deployment itself, so a template change that moves resources onto
// another workload cannot satisfy this check by accident.
function sizingMemoryLimit(text) {
  const deployment = objects(text, 'Deployment')
    .find(part => /app\.kubernetes\.io\/component: aisimulators/.test(part))
  assert.ok(deployment, 'the chart must render the sizing Deployment')
  const limit = /resources:\n\s+limits:\n\s+memory: (\S+)/.exec(deployment)?.[1]
  assert.ok(limit, 'the sizing container must state a memory limit')
  return limit
}

assert.equal(sizingMemoryLimit(defaults), '8Gi')
assert.equal(
  sizingMemoryLimit(render(['--set', 'aisimulators.resources.limits.memory=12Gi'])),
  '12Gi',
)

console.log('the site chart renders the names, probes, route timeout and sizing endpoint it documents')
