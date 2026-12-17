// Assert the fleet chart renders one namespaced updater per channel.
//
// `helm lint` checks the chart's shape, not its output. The invariants a chart
// edit can quietly break here are the ones that decide what a cluster does on
// its own: which schedule each channel runs on, that the suspended channel is
// suspended, that the updater upgrades the release the install names and never
// reuses the release's stored values, and that nothing is rendered outside the
// namespace. Reading the rendered text keeps this dependency-free, like
// check-site-chart.mjs.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const chart = readFileSync('deploy/fleet/Chart.yaml', 'utf8')
const appVersion = /^appVersion: "(.+)"$/m.exec(chart)?.[1]
assert.ok(appVersion, 'Chart.yaml must state an appVersion')

const VALUES = ['--set', 'valuesConfigMap=configiq-values']

function render(args = [], { throws = false } = {}) {
  try {
    return execFileSync(
      'helm',
      ['template', 'configiq-fleet', 'deploy/fleet', '--namespace', 'configiq', ...args],
      { encoding: 'utf8', stdio: 'pipe' },
    )
  } catch (error) {
    if (throws) return String(error.stderr ?? '')
    throw error
  }
}

/** The rendered documents, keyed by kind. */
function documents(text) {
  const docs = text.split(/^---$/m).filter((part) => part.trim())
  const byKind = new Map()
  for (const doc of docs) {
    const kind = /^kind: (\S+)$/m.exec(doc)?.[1]
    assert.ok(kind, `a rendered document has no kind:\n${doc}`)
    assert.ok(!byKind.has(kind), `two ${kind} documents rendered`)
    byKind.set(kind, doc)
  }
  return byKind
}

// A cluster that follows nothing by accident: the values file is named, the
// channel is one of three, and the channel that only runs on demand cannot be
// given a schedule.
assert.match(render([], { throws: true }), /valuesConfigMap is required/)
assert.match(
  render([...VALUES, '--set', 'channel=bogus'], { throws: true }),
  /channel "bogus" is not one of/,
)
assert.match(
  render([...VALUES, '--set', 'channel=manual', '--set', 'schedule=*/5 * * * *'], {
    throws: true,
  }),
  /the manual channel is suspended/,
)

const expected = {
  dev: { schedule: '*/5 * * * *', suspend: false },
  release: { schedule: '17 * * * *', suspend: false },
  manual: { schedule: '0 0 1 1 *', suspend: true },
}

for (const [channel, want] of Object.entries(expected)) {
  const text = render([...VALUES, '--set', `channel=${channel}`])
  const docs = documents(text)

  // One namespace only. A cluster-scoped kind here would outlive the release.
  assert.deepEqual(
    [...docs.keys()].sort(),
    ['CronJob', 'Role', 'RoleBinding', 'ServiceAccount'],
    `${channel}: unexpected kinds`,
  )
  for (const [kind, doc] of docs) {
    assert.match(doc, /^  namespace: configiq$/m, `${channel}: ${kind} is not namespaced here`)
  }

  const cron = docs.get('CronJob')
  assert.ok(
    cron.includes(`\n  schedule: "${want.schedule}"\n`),
    `${channel}: schedule is not ${want.schedule}`,
  )
  assert.ok(
    cron.includes(`\n  suspend: ${want.suspend}\n`),
    `${channel}: suspend is not ${want.suspend}`,
  )
  assert.match(cron, /^  concurrencyPolicy: Forbid$/m)
  assert.match(cron, /^ {10}restartPolicy: Never$/m)
  assert.match(cron, /runAsNonRoot: true/)
  assert.match(cron, /readOnlyRootFilesystem: true/)

  const rules = docs.get('Role')
  for (const resource of ['deployments', 'services', 'routes', 'replicasets', 'pods']) {
    assert.ok(rules.includes(`resources: ["${resource}"]`), `${channel}: Role cannot read ${resource}`)
  }

  assert.ok(
    cron.includes(`image: "ghcr.io/redhat-performance/configiq-fleet:${appVersion}"`),
    `${channel}: the updater image is not the chart's appVersion`,
  )

  function env(name) {
    const lines = cron.split('\n')
    const at = lines.findIndex((line) => line.trim() === `- name: ${name}`)
    assert.ok(at >= 0, `${channel}: no ${name} environment variable`)
    return /value: "([^"]*)"/.exec(lines[at + 1])?.[1]
  }
  assert.equal(env('CHANNEL'), channel)
  assert.equal(env('RELEASE_NAME'), 'configiq')
  assert.equal(env('VALUES_FILE'), '/config/values.yaml')

  // The values come from the ConfigMap the install names, mounted read-only,
  // because the updater never falls back to the release's stored values.
  assert.match(cron, /configMap:\n\s+name: configiq-values/)
  assert.match(cron, /mountPath: \/config\n\s+readOnly: true/)

  // The identity that upgrades the release is the one bound here, in this
  // namespace, to the Role that only covers it.
  const account = /^  name: (\S+)$/m.exec(docs.get('ServiceAccount'))?.[1]
  const role = /^  name: (\S+)$/m.exec(docs.get('Role'))?.[1]
  assert.ok(
    cron.includes(`\n          serviceAccountName: ${account}\n`),
    `${channel}: the Job does not run as ${account}`,
  )
  const binding = docs.get('RoleBinding')
  assert.ok(binding.includes(`\n  name: ${role}\n`), `${channel}: the binding names another Role`)
  assert.ok(binding.includes(`\n    name: ${account}\n`), `${channel}: the binding names another account`)
  assert.ok(!/^kind: ClusterRole/m.test(text), `${channel}: a ClusterRole was rendered`)
}

// `activeDeadlineSeconds` bounds the Job; `timeout` bounds the upgrade and
// `--atomic` spends the same budget again on the rollback, so a deadline at or
// below twice the timeout kills Helm mid-rollback.
const values = readFileSync('deploy/fleet/values.yaml', 'utf8')
const timeout = /^timeout: (\S+)$/m.exec(values)?.[1]
assert.ok(timeout, 'values.yaml must state a timeout')
const seconds = (spec) => {
  const [, amount, unit] = /^(\d+)([smh])$/.exec(spec) ?? []
  assert.ok(amount, `cannot read a duration from ${spec}`)
  return Number(amount) * { s: 1, m: 60, h: 3600 }[unit]
}
const deadline = Number(/^activeDeadlineSeconds: (\d+)$/m.exec(values)?.[1])
assert.ok(deadline > 2 * seconds(timeout), `deadline ${deadline}s is within twice timeout ${timeout}`)

// `serviceAccount.create=false` must mean "use an existing account": rendering
// one anyway makes Helm fail to import an account it does not own.
const external = documents(
  render([...VALUES, '--set', 'channel=release', '--set', 'serviceAccount.create=false']),
)
assert.ok(!external.has('ServiceAccount'), 'a ServiceAccount rendered with create=false')
assert.match(external.get('CronJob'), /^          serviceAccountName: default$/m)

// A scheduled upgrade must never take a hand-installed release over, and the
// channel gates have to be the ones the README promises.
const script = readFileSync('deploy/fleet/files/update.sh', 'utf8')
const code = script
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('#'))
  .join('\n')
assert.match(code, /--values "\$values"/)
assert.ok(!code.includes('--reuse-values'), 'the updater must not reuse stored values')
assert.match(code, /fleet\.managed=true/)
assert.match(code, /--atomic/)
// `dev` compares the image's revision label with the commit it cloned, so a
// poll during a build is a no-op instead of an upgrade to the previous image.
assert.match(code, /org\.opencontainers\.image\.revision/)
assert.match(code, /git ls-remote --tags/)
// The suspended channel needs a chart the operator supplied.
assert.match(code, /manual channel needs CHART_REF/)

console.log('the fleet chart renders one namespace and the channels it documents')
