// Assert the site chart renders the names, probes and sizing endpoint it
// documents.
//
// `helm lint` checks the chart's shape, not its output. These invariants are
// the ones a chart edit can quietly break and only a cluster would report:
// both workloads keep their suffix at the 63-character name limit, the probes
// outlast the health handler's five-second upstream budget, and an install
// without a sizing service does not point at one it never rendered.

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
  return execFileSync(
    'helm',
    ['install', 'configiq', 'deploy/chart', '--dry-run', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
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

/** The site container's AISIMULATORS_GATEWAY_URL value, as YAML renders it. */
function gatewayEnv(text) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line.includes('- name: AISIMULATORS_GATEWAY_URL'))
  assert.notEqual(start, -1, 'the site container must declare AISIMULATORS_GATEWAY_URL')
  for (const line of lines.slice(start + 1, start + 8)) {
    const value = /^\s*value: (.*)$/.exec(line)
    if (value) return value[1]
  }
  throw new Error('AISIMULATORS_GATEWAY_URL has no value or explicit empty value')
}

const defaults = render()
assert.deepEqual(
  names(defaults, 'Deployment').sort(),
  ['configiq-aisimulators', 'configiq-site'],
)
assert.deepEqual(
  names(defaults, 'Service').sort(),
  ['configiq-aisimulators', 'configiq-site'],
)

// The default image is a released tag, not a moving one, and both workloads
// run the same release.
assert.match(defaults, new RegExp(
  `image: ghcr\\.io/redhat-performance/configiq:${appVersion.replaceAll('.', '\\.')}$`, 'm'))
assert.match(defaults, new RegExp(
  `image: ghcr\\.io/redhat-performance/aisimulators:${appVersion.replaceAll('.', '\\.')}$`, 'm'))

// The health handler budgets five seconds for AISimulators before it answers,
// so both probes need a timeout above that budget.
assert.equal(defaults.match(/path: \/api\/health/g)?.length, 2)
assert.equal(defaults.match(/timeoutSeconds: 10/g)?.length, 2)

assert.equal(gatewayEnv(defaults), '"http://configiq-aisimulators:7860"')

// A maximum-length fullname still carries each suffix, so the two workloads
// and their Services stay distinct names.
const long = render(['--set', `fullnameOverride=${'a'.repeat(63)}`])
for (const kind of ['Deployment', 'Service']) {
  const rendered = names(long, kind)
  assert.equal(rendered.length, 2, `${kind} names: ${rendered.join(', ')}`)
  assert.equal(new Set(rendered).size, 2, `${kind} names collide: ${rendered.join(', ')}`)
  assert.ok(rendered.every(name => name.length <= 63), rendered.join(', '))
  assert.equal(rendered.filter(name => name.endsWith('-site')).length, 1, rendered.join(', '))
  assert.equal(
    rendered.filter(name => name.endsWith('-aisimulators')).length,
    1,
    rendered.join(', '),
  )
}

// Without a rendered service and without an explicit URL, the site must not be
// pointed at a Service name that does not exist.
const absent = render(['--set', 'aisimulators.enabled=false'])
assert.deepEqual(names(absent, 'Deployment'), ['configiq-site'])
assert.equal(gatewayEnv(absent), '""')

const shared = render([
  '--set', 'aisimulators.enabled=false',
  '--set', 'site.aisimulatorsUrl=https://sizing.example',
])
assert.deepEqual(names(shared, 'Deployment'), ['configiq-site'])
assert.equal(gatewayEnv(shared), '"https://sizing.example"')

// A configured URL wins even when the chart also renders its own Service.
const overridden = render(['--set', 'site.aisimulatorsUrl=https://shared.example'])
assert.deepEqual(
  names(overridden, 'Deployment').sort(),
  ['configiq-aisimulators', 'configiq-site'],
)
assert.equal(gatewayEnv(overridden), '"https://shared.example"')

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
