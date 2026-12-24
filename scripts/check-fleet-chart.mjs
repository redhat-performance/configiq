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

/** The value of an environment variable in a rendered CronJob. */
function envOf(manifest, name, label = 'render') {
  const lines = manifest.split('\n')
  const at = lines.findIndex((line) => line.trim() === `- name: ${name}`)
  assert.ok(at >= 0, `${label}: no ${name} environment variable`)
  const raw = /^value: "(.*)"$/.exec(lines[at + 1].trim())?.[1]
  assert.ok(raw !== undefined, `${label}: ${name} is not a quoted value`)
  // YAML escapes the quotes a JSON value carries; Kubernetes unescapes them
  // before the container sees the variable.
  return raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
}

// A cluster that follows nothing by accident: the values file is named, the
// channel is one of three, and the channel that only runs on demand cannot be
// given a schedule.
assert.match(render([], { throws: true }), /valuesConfigMap is required/)
assert.match(
  render([...VALUES, '--set', 'dev.images='], { throws: true }),
  /dev\.images must name at least one image/,
)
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
  for (const resource of ['deployments', 'services', 'routes', 'routes/custom-host', 'replicasets', 'pods']) {
    assert.ok(rules.includes(`resources: ["${resource}"]`), `${channel}: Role cannot read ${resource}`)
  }

  assert.ok(
    cron.includes(`image: "ghcr.io/redhat-performance/configiq-fleet:${appVersion}"`),
    `${channel}: the updater image is not the chart's appVersion`,
  )

  const env = (name) => envOf(cron, name, channel)
  assert.equal(env('CHANNEL'), channel)
  assert.equal(env('RELEASE_NAME'), 'configiq')
  assert.equal(env('VALUES_FILE'), '/config/values.yaml')

  // `dev` waits for, and pins, every image the site chart builds: the site
  // alone would leave the services on the released tag.
  const devImages = JSON.parse(env('DEV_IMAGES'))
  assert.deepEqual(
    devImages.map((image) => image.valuesKey),
    ['image', 'aisimulators.image', 'aicostings.image', 'aimanifests.image'],
    `${channel}: the dev channel does not follow every image the chart builds`,
  )
  for (const image of devImages) {
    assert.match(image.repository, /^ghcr\.io\/redhat-performance\//, `${channel}: ${image.repository}`)
  }

  // Nothing is mounted for the plugin unless a ConfigMap names its values:
  // without one, the updater reads them back from the release it found.
  assert.ok(!cron.includes('/plugin-config'), `${channel}: a plugin mount without a ConfigMap`)
  assert.ok(!cron.includes('PLUGIN_VALUES_FILE'), `${channel}: a plugin values file was named`)
  assert.equal(env('PLUGIN_RELEASE_NAME'), 'configiq-plugin')
  // The plugin is managed when its release exists, which no chart can know at
  // render time, so the Role can write ConfigMaps unconditionally.
  assert.ok(rules.includes('resources: ["configmaps"]'), `${channel}: Role cannot write ConfigMaps`)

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

// The plugin needs no switch: managing it is what an installed release means.
// The only choice is where its values come from — the release (the default) or
// a second ConfigMap, since one file cannot be given to two charts that take
// different keys.
const withPlugin = documents(
  render([
    ...VALUES,
    '--set', 'channel=dev',
    '--set', 'plugin.valuesConfigMap=configiq-plugin-values',
  ]),
)
const pluginCron = withPlugin.get('CronJob')
assert.equal(envOf(pluginCron, 'PLUGIN_RELEASE_NAME'), 'configiq-plugin')
assert.equal(envOf(pluginCron, 'PLUGIN_VALUES_FILE'), '/plugin-config/values.yaml')
assert.ok(
  pluginCron.includes(
    'configMap:\n                name: configiq-plugin-values',
  ),
  'the plugin values are not mounted from their ConfigMap',
)
assert.ok(
  pluginCron.includes('mountPath: /plugin-config'),
  'the plugin values are not mounted where the updater reads them',
)
assert.ok(
  withPlugin.get('Role').includes('resources: ["configmaps"]'),
  'the Role cannot write the plugin chart\'s site ConfigMap',
)
assert.deepEqual(
  [...withPlugin.keys()].sort(),
  ['CronJob', 'Role', 'RoleBinding', 'ServiceAccount'],
  'the plugin values ConfigMap rendered another kind',
)

// Neither extra is on by default: restarting the Dashboard and upgrading the
// updater each need a permission an install grants on purpose.
const defaults = documents(render([...VALUES, '--set', 'channel=release']))
assert.ok(!defaults.get('CronJob').includes('RESTART_DASHBOARD'), 'the Dashboard restart is on by default')
assert.ok(!defaults.get('CronJob').includes('SELF_UPGRADE'), 'self-upgrade is on by default')
for (const resource of ['cronjobs', 'serviceaccounts', 'roles', 'rolebindings']) {
  assert.ok(
    !defaults.get('Role').includes(`"${resource}"`),
    `the default Role can write ${resource}`,
  )
}

// The restart is an environment switch only. The Role that allows it lives in
// the Dashboard's namespace, which this release must not render: a release that
// writes there cannot be upgraded by an updater that holds a Role in its own.
const restart = documents(
  render([...VALUES, '--set', 'channel=release', '--set', 'plugin.restartDashboard=true']),
)
assert.equal(envOf(restart.get('CronJob'), 'RESTART_DASHBOARD'), 'true')
assert.deepEqual(
  [...restart.keys()].sort(),
  ['CronJob', 'Role', 'RoleBinding', 'ServiceAccount'],
  'the Dashboard restart rendered another kind',
)
for (const [kind, doc] of restart) {
  assert.match(doc, /^  namespace: configiq$/m, `restart: ${kind} is not namespaced here`)
}

// Self-upgrade: the grant names this release's own four objects, may only
// read and update them, and needs the one channel where a tag is the answer.
for (const channel of ['dev', 'manual']) {
  assert.match(
    render([...VALUES, '--set', `channel=${channel}`, '--set', 'selfUpgrade.enabled=true'], {
      throws: true,
    }),
    /selfUpgrade\.enabled needs channel=release/,
    `${channel}: self-upgrade was accepted`,
  )
}
const selfDocs = documents(
  render([...VALUES, '--set', 'channel=release', '--set', 'selfUpgrade.enabled=true']),
)
const selfCron = selfDocs.get('CronJob')
const selfRole = selfDocs.get('Role')
assert.equal(envOf(selfCron, 'SELF_UPGRADE'), 'true')
assert.equal(envOf(selfCron, 'FLEET_RELEASE_NAME'), 'configiq-fleet')
assert.equal(envOf(selfCron, 'FLEET_IMAGE_REPOSITORY'), 'ghcr.io/redhat-performance/configiq-fleet')
const ownName = /^  name: (\S+)$/m.exec(selfDocs.get('Role'))?.[1]
for (const resource of ['cronjobs', 'serviceaccounts', 'roles", "rolebindings']) {
  const at = selfRole.indexOf(`resources: ["${resource}"]`)
  assert.ok(at >= 0, `self-upgrade: Role cannot reach ${resource}`)
  const rule = selfRole.slice(at, selfRole.indexOf('verbs:', at))
  assert.ok(rule.includes(`resourceNames: ["${ownName}"]`), `self-upgrade: ${resource} is not limited to ${ownName}`)
  const verbs = /verbs: (\[.*\])/.exec(selfRole.slice(at))?.[1]
  assert.equal(verbs, '["get", "update", "patch"]', `self-upgrade: ${resource} verbs are ${verbs}`)
}
assert.ok(!selfRole.includes('"escalate"') && !selfRole.includes('"bind"'), 'self-upgrade may grant itself more')
assert.deepEqual(
  [...selfDocs.keys()].sort(),
  ['CronJob', 'Role', 'RoleBinding', 'ServiceAccount'],
  'self-upgrade rendered another kind',
)

// `activeDeadlineSeconds` bounds the Job; `timeout` bounds each upgrade and
// `--atomic` spends the same budget again on each rollback, so a run that moves
// both releases must cover four times the timeout.
const values = readFileSync('deploy/fleet/values.yaml', 'utf8')
const timeout = /^timeout: (\S+)$/m.exec(values)?.[1]
assert.ok(timeout, 'values.yaml must state a timeout')
const seconds = (spec) => {
  const [, amount, unit] = /^(\d+)([smh])$/.exec(spec) ?? []
  assert.ok(amount, `cannot read a duration from ${spec}`)
  return Number(amount) * { s: 1, m: 60, h: 3600 }[unit]
}
const deadline = Number(/^activeDeadlineSeconds: (\d+)$/m.exec(values)?.[1])
assert.ok(
  deadline > 4 * seconds(timeout),
  `deadline ${deadline}s does not cover two releases at twice timeout ${timeout}`,
)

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
// The suspended channel needs a chart the operator supplied. The plugin chart
// is optional there: an air-gapped cluster that did not mirror it still gets
// its site upgraded, and the run says the plugin stayed put.
assert.match(code, /manual channel needs CHART_REF/)
assert.match(code, /plugin\.chartRef is empty; leaving it where it is/)
// The two tag sequences are read separately; `plugin-v*` is not a site tag.
assert.match(code, /newest_tag ['"]plugin-['"]/)
// A plugin chart that writes another namespace is refused, not attempted.
assert.match(code, /registration\.manage=false/)
// An installed plugin is managed without any opt-in, and its values are the
// release's own when no ConfigMap names them.
assert.match(code, /if exists "\$plugin_release"; then/)
assert.match(code, /helm get values "\$plugin_release"/)
assert.match(code, /if has\("image"\) then/)
// Managing what is installed must not install it: the plugin upgrade path may
// not create a release.
assert.ok(!/upgrade "\$plugin_release"/.test(code), 'a plugin upgrade can create the release')

// The Dashboard restart is idempotent and retried: it compares the revision the
// Dashboard last restarted for with the plugin release's, and never moves a
// Dashboard that is not there. The updater upgrades itself last, only to a tag
// whose image exists, and never past the one it has.
assert.match(code, /configiq\.io\/plugin-revision/)
assert.match(code, /no \$dashboard_deployment in \$dashboard_namespace; nothing to restart/)
assert.match(code, /is not published; staying at/)
assert.ok(
  code.indexOf('upgrade_self\n') > code.indexOf('sync_dashboard\nfi'),
  'the updater must upgrade itself after the releases it moves',
)

// The updater also upgrades the plugin chart, and that chart renders more when
// its recipes service is on. A kind the Role cannot write fails the upgrade half
// way, so render the largest case (live review on, which adds a kubeconfig) and
// require a rule for every kind. An unknown kind fails here too, so a new kind
// cannot be added to the chart without deciding what the updater may do with it.
const WRITABLE = new Map([
  ['ConfigMap', 'configmaps'],
  ['Deployment', 'deployments'],
  ['NetworkPolicy', 'networkpolicies'],
  ['Service', 'services'],
])
const pluginRender = execFileSync(
  'helm',
  [
    'template', 'configiq-plugin', 'plugin/chart', '--namespace', 'configiq',
    '--set', 'siteUrl=https://configiq.example.com',
    '--set', 'registration.manage=false',
    '--set', 'recipes.enabled=true',
    '--set', 'recipes.inputs=recipes-inputs',
    '--set', 'recipes.image.tag=0.1.0',
    '--set', 'recipes.inventoryNamespace=inventory',
    '--set', 'recipes.targetProject=team',
    '--set', 'recipes.reviewerServiceAccount=reviewer',
  ],
  { encoding: 'utf8', stdio: 'pipe' },
)
const pluginKinds = new Set(
  [...pluginRender.matchAll(/^kind: (\S+)$/gm)].map((match) => match[1]),
)
const fleetRole = documents(render(VALUES)).get('Role')
for (const kind of pluginKinds) {
  const resource = WRITABLE.get(kind)
  assert.ok(resource, `the plugin chart renders a ${kind}, which this check has no rule for`)
  assert.ok(
    fleetRole.includes(`resources: ["${resource}"]`),
    `the updater's Role cannot write ${resource}, which the plugin chart renders with recipes on`,
  )
}
assert.ok(pluginKinds.has('NetworkPolicy'), 'the recipes service no longer renders its NetworkPolicy')

console.log('the fleet chart renders one namespace and the channels it documents')
