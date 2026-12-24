import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// Runs the real deploy/fleet/files/update.sh against stand-ins for the four
// programs it calls. What is under test is the script's decisions — when it
// restarts the Dashboard, when it upgrades itself, and what it refuses — not
// Helm or Kubernetes.

const script = resolve('deploy/fleet/files/update.sh')

const hasTools = (() => {
  try {
    execFileSync('jq', ['--version'], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
})()

const STUBS = {
  helm: `#!/usr/bin/env bash
printf 'helm %s\\n' "$*" >> "$LOG"
read_state() { [ -f "$STATE/$1" ] && cat "$STATE/$1" || printf '%s' "$2"; }
case "$1" in
  status)
    [ -f "$STATE/exists-$2" ] || { echo "Error: release: not found" >&2; exit 1; }
    printf '{"version": %s}' "$(read_state "revision-$2" 1)"
    ;;
  get)
    case "$2" in
      values) read_state "values-$3" '{}' ;;
      metadata) read_state "metadata-$3" '{}' ;;
    esac
    ;;
  template) ;;
  upgrade) [ -f "$STATE/fail-upgrade-$2" ] && { echo "forbidden" >&2; exit 1; }; true ;;
esac
`,
  kubectl: `#!/usr/bin/env bash
printf 'kubectl %s\\n' "$*" >> "$LOG"
case "$*" in
  *"get deployment"*)
    [ -f "$STATE/dashboard.json" ] || { echo 'Error from server (NotFound): deployments.apps "rhods-dashboard" not found' >&2; exit 1; }
    if [ -f "$STATE/rollout-finishes" ]; then
      if [ -f "$STATE/rollout-polls" ]; then
        jq '.status.observedGeneration = .metadata.generation | .status.replicas = .spec.replicas | .status.updatedReplicas = .spec.replicas | .status.availableReplicas = .spec.replicas' "$STATE/dashboard.json"
      else
        touch "$STATE/rollout-polls"
        cat "$STATE/dashboard.json"
      fi
    else
      cat "$STATE/dashboard.json"
    fi
    ;;
  *"patch deployment"*)
    revision="$(printf '%s' "$*" | jq -rR 'capture("plugin-revision\\":\\"(?<r>[0-9]+)").r')"
    if [ -f "$STATE/stuck" ]; then
      jq --arg r "$revision" '.spec.template.metadata.annotations["configiq.io/plugin-revision"]=$r | .metadata.generation+=1' \\
        "$STATE/dashboard.json" > "$STATE/dashboard.next"
    else
      jq --arg r "$revision" '.spec.template.metadata.annotations["configiq.io/plugin-revision"]=$r | .metadata.generation+=1 | .status.observedGeneration=.metadata.generation' \\
        "$STATE/dashboard.json" > "$STATE/dashboard.next"
    fi
    mv "$STATE/dashboard.next" "$STATE/dashboard.json"
    ;;
esac
`,
  git: `#!/usr/bin/env bash
printf 'git %s\\n' "$*" >> "$LOG"
case "$1" in
  ls-remote)
    pattern="\${@: -1}"
    case "$pattern" in
      plugin-v*) printf 'aaa\\trefs/tags/plugin-v0.3.0\\naaa\\trefs/tags/plugin-v0.2.1\\n' ;;
      v*) printf 'bbb\\trefs/tags/v1.0.0\\nbbb\\trefs/tags/v0.9.0\\nbbb\\trefs/tags/v1.0.0-rc.1\\n' ;;
    esac
    ;;
  clone) mkdir -p "\${@: -1}/deploy/fleet" "\${@: -1}/deploy/chart" "\${@: -1}/plugin/chart" ;;
  -C) echo 0123456789abcdef ;;
esac
`,
  skopeo: `#!/usr/bin/env bash
printf 'skopeo %s\\n' "$*" >> "$LOG"
[ -f "$STATE/no-image" ] && exit 1
echo "sha256:abc 0123456789abcdef"
`,
  sleep: `#!/usr/bin/env bash
exit 0
`,
}

const roots = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const dashboard = (revision) => ({
  metadata: { generation: 3 },
  spec: {
    replicas: 2,
    template: {
      metadata: {
        annotations: revision === undefined ? {} : { 'configiq.io/plugin-revision': String(revision) },
      },
    },
  },
  status: { observedGeneration: 3, replicas: 2, updatedReplicas: 2, availableReplicas: 2 },
})

/**
 * One run of the updater.
 * `plugin` is the plugin release's state, or null for a cluster without one.
 */
function run({
  channel = 'release',
  env = {},
  plugin = { revision: 5, release: 'plugin-v0.3.0' },
  site = 'v1.0.0',
  fleet,
  dashboardState,
  files = [],
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fleet-update-'))
  roots.push(root)
  const bin = join(root, 'bin')
  const state = join(root, 'state')
  mkdirSync(bin)
  mkdirSync(state)
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(bin, name), body)
    chmodSync(join(bin, name), 0o755)
  }

  const values = 'route:\n  host: example\n'
  writeFileSync(join(root, 'values.yaml'), values)
  const valuesDigest = createHash('sha256').update(values).digest('hex')

  writeFileSync(join(state, 'exists-configiq'), '')
  writeFileSync(
    join(state, 'values-configiq'),
    JSON.stringify({ fleet: { managed: true, release: site, valuesDigest } }),
  )
  if (plugin) {
    writeFileSync(join(state, 'exists-configiq-plugin'), '')
    writeFileSync(join(state, 'revision-configiq-plugin'), String(plugin.revision))
    const pluginValues = {}
    writeFileSync(join(state, 'values-configiq-plugin'), JSON.stringify(pluginValues))
  }
  if (fleet) writeFileSync(join(state, 'metadata-configiq-fleet'), JSON.stringify(fleet))
  if (dashboardState !== undefined) {
    writeFileSync(join(state, 'dashboard.json'), JSON.stringify(dashboardState))
  }
  for (const name of files) writeFileSync(join(state, name), '')
  // The plugin's own marker decides whether it is already current: keep it
  // consistent with the revision a test chose.
  if (plugin) {
    const pluginDigest = createHash('sha256').update('{}\n').digest('hex')
    writeFileSync(
      join(state, 'values-configiq-plugin'),
      JSON.stringify({
        fleet: { managed: true, release: plugin.release, valuesDigest: pluginDigest },
      }),
    )
  }

  const log = join(root, 'log')
  writeFileSync(log, '')
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      LOG: log,
      STATE: state,
      CHANNEL: channel,
      POD_NAMESPACE: 'configiq',
      VALUES_FILE: join(root, 'values.yaml'),
      GIT_REPOSITORY: 'https://example.invalid/configiq',
      DASHBOARD_ROLLOUT_SECONDS: '1',
      ...env,
    },
  })
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
  return { ...result, calls, out: `${result.stdout}${result.stderr}`, state }
}

const patches = (calls) => calls.filter((call) => call.startsWith('kubectl') && call.includes('patch'))
const upgrades = (calls, release) =>
  calls.filter((call) => call.startsWith('helm upgrade') && call.startsWith(`helm upgrade ${release} `))

describe.skipIf(!hasTools)('update.sh: the Dashboard restart', () => {
  it('restarts the Dashboard once for a plugin revision it has not served', () => {
    const result = run({ env: { RESTART_DASHBOARD: 'true' }, dashboardState: dashboard() })
    expect(result.status).toBe(0)
    expect(patches(result.calls)).toHaveLength(1)
    expect(patches(result.calls)[0]).toContain('"configiq.io/plugin-revision":"5"')
    expect(result.out).toContain('the Dashboard restarted and serves plugin revision 5')
  })

  it('leaves a Dashboard alone when it already serves that revision', () => {
    const result = run({ env: { RESTART_DASHBOARD: 'true' }, dashboardState: dashboard(5) })
    expect(result.status).toBe(0)
    expect(patches(result.calls)).toHaveLength(0)
    expect(result.out).toContain('already serves plugin revision 5')
  })

  it('restarts again for the next revision, which is also how a failed restart is retried', () => {
    const result = run({
      env: { RESTART_DASHBOARD: 'true' },
      plugin: { revision: 6, release: 'plugin-v0.3.0' },
      dashboardState: dashboard(5),
    })
    expect(patches(result.calls)[0]).toContain('"configiq.io/plugin-revision":"6"')
  })

  it('skips a cluster without a Dashboard instead of failing the run', () => {
    const result = run({ env: { RESTART_DASHBOARD: 'true' } })
    expect(result.status).toBe(0)
    expect(patches(result.calls)).toHaveLength(0)
    expect(result.out).toContain('nothing to restart')
  })

  it('fails the run when the Dashboard does not finish rolling out', () => {
    const result = run({
      env: { RESTART_DASHBOARD: 'true' },
      dashboardState: dashboard(),
      files: ['stuck'],
    })
    expect(result.status).not.toBe(0)
    expect(result.out).toContain('did not finish restarting')
  })

  it('resumes checking a rollout that timed out on the same plugin revision', () => {
    const first = run({
      env: { RESTART_DASHBOARD: 'true' },
      dashboardState: dashboard(),
      files: ['stuck'],
    })
    expect(first.status).not.toBe(0)
    expect(patches(first.calls)).toHaveLength(1)
    const incomplete = JSON.parse(readFileSync(join(first.state, 'dashboard.json'), 'utf8'))
    expect(incomplete.spec.template.metadata.annotations['configiq.io/plugin-revision']).toBe('5')

    const second = run({
      env: { RESTART_DASHBOARD: 'true' },
      dashboardState: incomplete,
      files: ['rollout-finishes'],
    })
    expect(second.status).toBe(0)
    expect(patches(second.calls)).toHaveLength(0)
    expect(second.out).toContain('finished rolling out and serves plugin revision 5')
  })

  it('leaves a manual OCI plugin release alone when chart version and values match', () => {
    const result = run({
      channel: 'manual',
      env: {
        CHART_REF: 'oci://example.invalid/configiq',
        CHART_VERSION: '1.0.0',
        PLUGIN_CHART_REF: 'oci://example.invalid/configiq-plugin',
        PLUGIN_CHART_VERSION: '0.2.1',
      },
      plugin: { revision: 5, release: '0.2.1' },
      dashboardState: dashboard(5),
    })
    expect(result.status).toBe(0)
    expect(upgrades(result.calls, 'configiq-plugin')).toHaveLength(0)
    expect(result.out).toContain('plugin already at 0.2.1')
  })

  it('does not touch the Dashboard without the switch, and says how to restart it', () => {
    const result = run({
      plugin: { revision: 5, release: 'plugin-v0.2.1' },
      dashboardState: dashboard(),
    })
    expect(result.status).toBe(0)
    expect(result.calls.some((call) => call.startsWith('kubectl'))).toBe(false)
    expect(result.out).toContain('rollout restart deploy/rhods-dashboard')
  })

  it('restarts nothing on a cluster that has no plugin', () => {
    const result = run({
      env: { RESTART_DASHBOARD: 'true' },
      plugin: null,
      dashboardState: dashboard(),
    })
    expect(result.status).toBe(0)
    expect(result.calls.some((call) => call.startsWith('kubectl'))).toBe(false)
  })
})

describe.skipIf(!hasTools)('update.sh: the updater upgrades itself', () => {
  const env = { SELF_UPGRADE: 'true', FLEET_RELEASE_NAME: 'configiq-fleet' }

  it('moves to the newest release, last, keeping its own values', () => {
    const result = run({ env, fleet: { appVersion: '0.9.0', version: '0.1.0' }, plugin: null })
    expect(result.status).toBe(0)
    const own = upgrades(result.calls, 'configiq-fleet')
    expect(own).toHaveLength(1)
    expect(own[0]).toContain('--reset-then-reuse-values')
    expect(own[0]).toContain('--atomic')
    expect(result.out).toContain('the updater is now at 1.0.0')
    expect(result.calls.some((call) => call.includes('configiq-fleet:1.0.0'))).toBe(true)
  })

  it('moves its CronJob image to the target release even when the release pinned one', () => {
    const result = run({ env, fleet: { appVersion: '0.9.0', version: '0.1.0' }, plugin: null })
    const own = upgrades(result.calls, 'configiq-fleet')
    expect(own).toHaveLength(1)
    expect(own[0]).toContain('--set-string image.repository=ghcr.io/redhat-performance/configiq-fleet')
    expect(own[0]).toContain('--set-string image.tag=1.0.0')
    expect(own[0]).toContain('--set-string image.digest=')
  })

  it('does nothing when it is current, and never moves backwards', () => {
    for (const appVersion of ['1.0.0', '1.1.0']) {
      const result = run({ env, fleet: { appVersion, version: '0.2.0' }, plugin: null })
      expect(result.status).toBe(0)
      expect(upgrades(result.calls, 'configiq-fleet')).toHaveLength(0)
      expect(result.out).toContain(`the updater is already at ${appVersion}`)
    }
  })

  it('ignores a pre-release tag', () => {
    const result = run({ env, fleet: { appVersion: '0.9.0', version: '0.1.0' }, plugin: null })
    expect(result.out).not.toContain('1.0.0-rc.1')
  })

  it('stays put when the image for that release is not published', () => {
    const result = run({
      env,
      fleet: { appVersion: '0.9.0', version: '0.1.0' },
      plugin: null,
      files: ['no-image'],
    })
    expect(result.status).not.toBe(0)
    expect(upgrades(result.calls, 'configiq-fleet')).toHaveLength(0)
    expect(result.out).toContain('is not published; staying at 0.9.0')
  })

  it('reports a refused upgrade and keeps the release it has', () => {
    const result = run({
      env,
      fleet: { appVersion: '0.9.0', version: '0.1.0' },
      plugin: null,
      files: ['fail-upgrade-configiq-fleet'],
    })
    expect(result.status).not.toBe(0)
    expect(result.out).toContain('cannot upgrade the updater to 1.0.0; it stays at 0.9.0')
  })

  it('does not upgrade itself on a channel that does not follow tags', () => {
    const result = run({
      env: { ...env, CHART_REF: tmpdir() },
      channel: 'manual',
      fleet: { appVersion: '0.9.0', version: '0.1.0' },
      plugin: null,
    })
    expect(result.status).toBe(0)
    expect(upgrades(result.calls, 'configiq-fleet')).toHaveLength(0)
    expect(result.out).toContain('release channel only')
  })

  it('does not move itself when the releases it exists to move failed', () => {
    const result = run({
      env,
      fleet: { appVersion: '0.9.0', version: '0.1.0' },
      plugin: null,
      site: 'v0.9.0',
      files: ['fail-upgrade-configiq'],
    })
    expect(result.status).not.toBe(0)
    expect(upgrades(result.calls, 'configiq-fleet')).toHaveLength(0)
  })

  it('is off unless asked for', () => {
    const result = run({ fleet: { appVersion: '0.9.0', version: '0.1.0' }, plugin: null })
    expect(upgrades(result.calls, 'configiq-fleet')).toHaveLength(0)
  })
})
