'use strict';

/** A fake `az` for scripts/demi-devbox.sh, and the helpers that run the script against it. */

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'demi-devbox.sh');

const TEST_SUB = '7897ceb1-9a86-4639-87d7-7f9ff67142b3';
const PROD_SUB = 'be5924ac-1083-4a1b-be92-7b444882cfd9';
const ASSIGNMENT_ID = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Search/' +
  'searchServices/svc/providers/Microsoft.Authorization/roleAssignments/fake-id';

/**
 * Answers `vm run-command invoke` with one `DEMI_STEP <name> <rc>` block per step, then `DEMI_EXIT=`
 * as the real remote script appends it, since run-command drops the remote exit code.
 */
const FAKE_AZ = `#!/usr/bin/env bash
# One log line per call: the run-command payloads are multi-line shell, and a raw echo would split
# one call across several lines and make "what ran on the VM" unreadable. One write, too: Ctrl-C
# reaches this process, and a line cut off before its newline would glue the next call onto it.
line="\${*//$'\\n'/ } "
printf '%s\\n' "$line" >> "\${AZ_LOG}"

state="$(dirname "\${AZ_LOG}")"
# \`called-vm-run-command-delete\` and the like: the events SIGNAL_DRIVER waits on.
touch "\${state}/called-$1-$2-\${3:-}"

sub=""; scripts=""; name=""; file=""; query=""; outuri=""; prev=""
for a in "$@"; do
  case "$prev" in
    --subscription) sub="$a" ;;
    --scripts|--script) scripts="$a" ;;
    --name|-n) name="$a" ;;
    -f) file="$a" ;;
    --query) query="$a" ;;
    --output-blob-uri) outuri="$a" ;;
  esac
  prev="$a"
done

# Each call to a counter returns how many times it has been called before, so a test can say
# "not ready for the first N checks".
# Written aside and renamed into place, so a signal mid-write never leaves an empty counter.
count() { local f="\${state}/count-$1" n=0; [[ -f "$f" ]] && n="$(cat "$f")"; echo $((n + 1)) > "$f.$$"; mv -f "$f.$$" "$f"; echo "$n"; }

# The raw instanceView JSON: AZ_IV for the first AZ_READY_AFTER checks, a settled VM after that.
# The script classifies it itself, so the fake never decides what counts as ready.
READY_IV='{"statuses":[{"code":"ProvisioningState/succeeded"},{"code":"PowerState/running"}],"vmAgent":{"statuses":[{"code":"ProvisioningState/succeeded","displayStatus":"Ready","message":"Guest Agent is running"}],"extensionHandlers":[]},"extensions":[]}'
instance_view() {
  if [[ -n "\${AZ_IV_FAIL:-}" ]]; then echo "ERROR: (AuthorizationFailed) no read on the VM" >&2; exit 1; fi
  local n; n="$(count iv)"
  # AZ_UNREADY_FROM: AZ_IV again from that check on (AZ_IV_LATE when set), for a VM that gets busy
  # partway through a run.
  if [[ "$n" -ge "\${AZ_UNREADY_FROM:-999999}" ]]; then echo "\${AZ_IV_LATE:-$AZ_IV}"
  elif [[ "$n" -ge "\${AZ_READY_AFTER:-0}" ]]; then echo "\${AZ_IV_READY:-$READY_IV}"; else echo "\${AZ_IV}"; fi
}

run_command() {
  case "$1" in
    invoke)
      # conflict: refused before the VM saw it. Anything else: a transport error after it ran.
      case "\${AZ_INVOKE_FAIL:-}" in
        conflict) echo "ERROR: (Conflict) Run command extension execution is in progress. Please wait for completion before invoking a run command." >&2; exit 1 ;;
        ?*) echo "ERROR: HTTPSConnectionPool(host='management.azure.com', port=443): Read timed out." >&2; exit 1 ;;
      esac
      echo "Enable succeeded:"
      echo "[stdout]"
      # The real call keeps the last 4096 bytes of stdout. A managed run's blob keeps all of it.
      remote_stdout "$scripts" | tail -c 4096 ;;
    create)
      if [[ -n "\${AZ_CREATE_FAIL:-}" ]]; then
        echo "ERROR: (AuthorizationFailed) cannot write https://acct.blob.core.windows.net/devbox-run-output/x/stdout?sv=1&sig=FAKESIG" >&2
        exit 1
      fi
      [[ "$outuri" != @* ]] || echo "\${outuri#@}" > "\${state}/sas-path"
      [[ -z "\${AZ_CREATE_SLEEP:-}" ]] || { touch "\${state}/create-sleeping"; sleep "\${AZ_CREATE_SLEEP}"; }
      # The real CLI prints the resource, blob URIs and their SAS included, unless told -o none.
      [[ "$*" == *"-o none"* ]] || echo "{\\"outputBlobUri\\": \\"https://fake/\${name}/stdout?sig=FAKESIG\\"}"
      # \`@file\`: what the SAS file held and how it was protected, for the tests to read back.
      if [[ "$outuri" == @* ]]; then
        cat "\${outuri#@}" > "\${state}/sas-seen"
        stat -c %a "\${outuri#@}" > "\${state}/sas-mode"
      fi
      [[ -n "\${AZ_NO_BLOB:-}" ]] || remote_stdout "$scripts" >"\${state}/blob-\${name}-stdout"
      [[ -z "\${AZ_STDERR_TEXT:-}" ]] || echo "\${AZ_STDERR_TEXT}" > "\${state}/blob-\${name}-stderr" ;;
    delete)
      [[ -z "\${AZ_DELETE_SLEEP:-}" ]] || sleep "\${AZ_DELETE_SLEEP}"
      if [[ -n "\${AZ_DELETE_NOTFOUND:-}" ]]; then echo "ERROR: (ResourceNotFound) The Resource was not found." >&2; exit 1; fi ;;
    show)
      if [[ "$query" == *executionMessage* ]]; then
        echo "\${AZ_EXEC_MESSAGE:-Execution failed: Error creating AppendBlob: StatusCode=403, ErrorCode=AuthorizationPermissionMismatch, QueryParameterName=sig, QueryParameterValue=FAKESIG}"
        return
      fi
      n="$(count show)"
      if [[ "$n" -lt "\${AZ_PENDING_POLLS:-0}" ]]; then echo "Creating Pending"; return; fi
      if [[ "$n" -lt $(( \${AZ_PENDING_POLLS:-0} + \${AZ_RUNNING_POLLS:-0} )) ]]; then echo "Succeeded Running"; return; fi
      echo "\${AZ_PROV_STATE:-Succeeded} \${AZ_EXEC_STATE:-Succeeded}" ;;
  esac
}

# \`--scripts\` is invoke's flag, \`--script\` the managed run command's. Written outside the payload
# directory and renamed in, so a signal never leaves an empty or half-written payload there.
if [[ -n "\${AZ_PAYLOAD_DIR:-}" && "$*" == *--script* ]]; then
  payload="$(mktemp "\${state}/payload-XXXXXX")"; printf "%s" "$scripts" > "$payload"; mv "$payload" "\${AZ_PAYLOAD_DIR}/"
fi

group() { if [[ "$sub" == "${PROD_SUB}" ]]; then echo "rg-demi-prod"; else echo "c4b0a8-test-rg"; fi; }

# The names the payload's loop walks. The script sends them as a literal \`for n in a b; do\`, and
# \`all\` is the label a run that named no index carries.
names_of() { sed -n "s/.*for n in \\([A-Za-z0-9 _-]*\\); do.*/\\1/p" <<<"$1" | head -1; }

# The indexers handed to reset-and-run-indexers.js: the words between the script name and the
# newline that ends the remote command. Grepping for *-indexer would also match the script's own
# filename.
indexers_of() {
  local rest="\${1##*reset-and-run-indexers.js }"
  echo "\${rest%%$'\\n'*}"
}

# AZ_DRIFT / AZ_DRY_FAIL: "1" for every index, or a comma list to fail just those. One payload now
# carries every name, so this is what lets a test mix a clean index with a dirty one.
fails_for() {
  local want="$1" name="$2"
  [[ -n "$want" ]] || return 1
  [[ "$want" == "1" || ",\${want}," == *",\${name},"* ]]
}

# The transcript reset-and-run-indexers.js prints on the VM. AZ_INDEXER_* pick which one.
indexer_transcript() {
  local n
  # Each value in the payload is single-quoted twice over, so match the digit rather than the
  # literal \`='1'\`.
  local nowait='DEMI_NO_WAIT=[^ ]*1'
  for n in $(indexers_of "$1"); do
    echo "DEMI_BEFORE \${n} status=success start=2026-09-08T20:00:00Z"
    if [[ -n "\${AZ_INDEXER_INPROGRESS:-}" ]]; then echo "DEMI_BUSY \${n}"; bad=1; return; fi
    echo "DEMI_RESET \${n} 204"
    echo "DEMI_RUN \${n} \${AZ_RUN_STATUS:-202}"
    if [[ "$1" =~ $nowait ]]; then echo "DEMI_NOWAIT \${n}"; continue; fi
    echo "DEMI_POLL \${n} inProgress items=0"
    case "\${AZ_INDEXER_OUTCOME:-success}" in
      warn) echo "DEMI_WARN \${n} still running after 4800s; check its status before resetting again" ;;
      notreset) echo "DEMI_RESET_NOT_APPLIED \${n}"; bad=1; return ;;
      failure)
        echo "DEMI_RESULT name=\${n} status=transientFailure items=0 failed=3 tracking=null"
        echo "DEMI_FAIL \${n} ended transientFailure"; bad=1; return ;;
      *) echo "DEMI_RESULT name=\${n} status=success items=61587 failed=0 tracking=null" ;;
    esac
  done
}

remote_stdout() {
  local s="$1" name disp bad=0
  [[ "$s" != *"echo DEMI_START;"* ]] || echo "DEMI_START"
  for name in $(names_of "$s"); do
    # \`all\` is the script's label for "no --only"; the real tool still reports an index name.
    disp="$name"; [[ "$disp" != all ]] || disp=documents
    if [[ "$s" == *"--check"* ]]; then
      if fails_for "\${AZ_DRIFT:-}" "$name"; then
        echo "drift \${disp}: missing fields fileSize"; echo "DEMI_STEP \${name} 1"; bad=1
      else
        echo "ok \${disp}"; echo "DEMI_STEP \${name} 0"
      fi
    elif [[ "$s" == *"apply-search-definitions.js --live"* ]]; then
      if [[ -n "\${AZ_LIVE_FAIL:-}" ]]; then echo "PUT refused"; echo "DEMI_STEP \${name} 1"; bad=1; continue; fi
      echo "applied 2 definition(s) to \${disp}."
      echo "DEMI_STEP \${name} 0"
    elif [[ "$s" == *"apply-search-definitions.js"* ]]; then
      echo "index    \${disp}                exists   <- \${disp}.json"
      if [[ -n "\${AZ_DS_DIFFERS:-}" ]]; then
        echo "  !! data source demi-documents-ds DIFFERS from the committed copy. The indexer will"
      fi
      if fails_for "\${AZ_DRY_FAIL:-}" "$name"; then
        echo "the live index could not be read."; echo "DEMI_STEP \${name} 1"; bad=1
      else
        echo "dry run — nothing was written."; echo "DEMI_STEP \${name} 0"
      fi
    fi
  done

  # The data source PUT rides on the same payload as the live apply, behind an && the devbox
  # evaluates: a failed index PUT means it never runs.
  if [[ "$s" == *"put-search-datasources.js"* && "$bad" -eq 0 ]]; then
    echo "demi-documents-ds 204 -> demicosmos/documents"
    echo "DEMI_STEP datasources 0"
  fi
  if [[ "$s" == *"reset-and-run-indexers.js"* ]]; then indexer_transcript "$s"; fi
  # A one-off \`run\`: as many lines as asked for, and the exit code asked for.
  if [[ -n "\${AZ_RUN_LINES:-}" ]]; then seq 1 "\${AZ_RUN_LINES}"; bad="\${AZ_RUN_EXIT:-0}"; fi
  # AZ_NOISY: part of a payload. The matching call prints over 4 KB after its real lines.
  if [[ -n "\${AZ_NOISY:-}" && "$s" == *"\${AZ_NOISY}"* ]]; then seq 1 2000; fi

  [[ -n "\${AZ_NO_EXIT_LINE:-}" ]] || echo "DEMI_EXIT=\${bad}"
}

case "$1 $2" in
  "account show") echo "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" ;;
  # AZ_COSMOS_GROUPS: one group per Cosmos account, comma separated.
  "resource list")
    if [[ "$*" == *DocumentDB* && -n "\${AZ_COSMOS_GROUPS:-}" ]]; then tr ',' '\\n' <<<"\${AZ_COSMOS_GROUPS}"; else group; fi ;;
  "resource show")
    echo "/subscriptions/$sub/resourceGroups/$(group)/providers/Microsoft.ManagedIdentity/userAssignedIdentities/demi-identity-x" ;;
  "role assignment")
    case "$3" in
      list)
        if [[ -n "\${AZ_RBAC_DENIED:-}" && "$*" == *"[0].id"* ]]; then
          echo "AADSTS70043: The refresh token has expired due to inactivity." >&2
          exit 1
        fi
        echo "${ASSIGNMENT_ID}" ;;
      create) echo "${ASSIGNMENT_ID}" ;;
      delete) ;;
    esac ;;
  "identity show") echo "fake-principal-id" ;;
  "vm start") [[ -z "\${AZ_START_FAIL:-}" ]] || { echo "ERROR: (OperationNotAllowed) Operation 'start' is not allowed." >&2; exit 1; } ;;
  "vm deallocate") [[ -z "\${AZ_DEALLOCATE_FAIL:-}" ]] || { echo "ERROR: (AuthorizationFailed) no deallocate on the VM" >&2; exit 1; } ;;
  "vm get-instance-view") instance_view ;;
  "vm run-command") run_command "$3" "$@" ;;
  "storage account") echo "demifctestfake" ;;
  "storage blob")
    case "$3" in
      generate-sas) echo "https://demifctestfake.blob.core.windows.net/devbox-run-output/\${name}?sig=FAKESIG" ;;
      download)
        src="\${state}/blob-\${name//\\//-}"
        if [[ -n "\${AZ_DOWNLOAD_FAIL:-}" ]]; then echo "ERROR: (AuthorizationFailure) This request is not authorized." >&2; exit 1; fi
        [[ -f "$src" ]] || { printf 'ERROR: The specified blob does not exist.\nErrorCode:BlobNotFound\n' >&2; exit 1; }
        cp "$src" "$file" ;;
    esac ;;
  "storage container") [[ -z "\${AZ_CONTAINER_FAIL:-}" ]] || { echo "ERROR: AuthorizationPermissionMismatch" >&2; exit 1; } ;;
esac
exit 0
`;

/**
 * INT goes to the whole process group, as a terminal Ctrl-C does; other signals to the script alone.
 * The driver's own exit, spawnSync timeout included, takes the group down so no poll outlives tmp.
 */
const SIGNAL_DRIVER = `set -m
signals="$1"; shift
state="$(dirname "$AZ_LOG")"
"$@" & pid=$!
trap 'kill -TERM -- "-$pid" 2>/dev/null; kill -KILL -- "-$pid" 2>/dev/null' EXIT
trap 'exit 143' TERM
for s in $signals; do
  until [[ -e "$state/\${s%%:*}" ]]; do kill -0 "$pid" 2>/dev/null || break 2; sleep 0.05; done
  sig="\${s#*:}"; target="$pid"; [[ "$sig" != INT ]] || target="-$pid"
  kill -"$sig" -- "$target" 2>/dev/null
done
wait "$pid"`;

/**
 * Run the script with the fake az, returning {status, stdout, stderr, calls, remote}.
 * `opts.signals`: see SIGNAL_DRIVER.
 */
function run(args, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-devbox-'));
  const az = path.join(dir, 'az');
  const log = path.join(dir, 'az.log');
  const payloadDir = path.join(dir, 'payloads');
  fs.mkdirSync(payloadDir);
  fs.writeFileSync(az, FAKE_AZ, { mode: 0o755 });
  fs.writeFileSync(log, '');

  const argv = opts.signals
    ? ['-c', SIGNAL_DRIVER, 'driver', opts.signals, 'bash', SCRIPT, ...args]
    : [SCRIPT, ...args];
  const res = spawnSync('bash', argv, {
    encoding: 'utf8',
    timeout: opts.timeout || 60000,
    input: opts.input === undefined ? '' : opts.input,
    env: {
      ...process.env,
      AZ: az,
      // The shim also goes on PATH, so anything reaching for a bare `az` finds the fake too.
      PATH: `${dir}:${process.env.PATH}`,
      AZ_LOG: log,
      AZ_PAYLOAD_DIR: payloadDir,
      // The RBAC-replication poll in with-search-admin.sh sleeps for real.
      POLL_SLEEP: '0',
      // Carried into the payload rather than slept on here; a test that let the default through
      // would wait 30 s per tick on the VM's behalf.
      INDEXER_POLL_SLEEP: '0',
      DEVBOX_READY_SLEEPS: '0',
      DEVBOX_RUN_POLL_SLEEP: '0',
      ...(opts.env || {})
    }
  });

  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  // The verbatim `--scripts` value of every run-command call, before the log flattens its newlines.
  const payloads = fs.readdirSync(payloadDir).sort()
    .map(f => fs.readFileSync(path.join(payloadDir, f), 'utf8'));
  // What the fake found in the `@file` a managed create was handed, and that file's mode.
  const readState = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8').trim() : '');
  const sasSeen = readState('sas-seen');
  const sasMode = readState('sas-mode');
  const sasPath = readState('sas-path');
  fs.rmSync(dir, { recursive: true, force: true });
  // What was actually sent to the VM, one entry per run-command that carried a script.
  const remote = calls.filter(c => /^vm run-command (invoke|create) /.test(c));
  return { ...res, calls, remote, payloads, sasSeen, sasMode, sasPath };
}

/** A raw instanceView, shaped like `az vm get-instance-view --query instanceView` returns it. */
function iv({ power = 'running', agent = 'Ready', msg = 'Guest Agent is running', ext = [], handlers = [] } = {}) {
  return JSON.stringify({
    statuses: [{ code: 'ProvisioningState/succeeded' }, { code: `PowerState/${power}` }],
    vmAgent: {
      statuses: [{ code: 'ProvisioningState/succeeded', displayStatus: agent, message: msg }],
      extensionHandlers: handlers.map(([type, code]) => ({ type, status: { code } }))
    },
    extensions: ext.map(([name, code]) => (code ? { name, statuses: [{ code }] } : { name }))
  });
}

const PROD_IV = iv({
  ext: ['AzureMonitorLinuxAgent', 'AzurePolicyforLinux', 'ChangeTracking-Linux', 'MDE.Linux']
    .map(n => [n, 'ProvisioningState/succeeded']),
  handlers: [
    ['Microsoft.Azure.Monitor.AzureMonitorLinuxAgent', 'ProvisioningState/succeeded'],
    ['Microsoft.GuestConfiguration.ConfigurationforLinux', 'ProvisioningState/succeeded'],
    ['Microsoft.Azure.ChangeTrackingAndInventory.ChangeTracking-Linux', 'ProvisioningState/NotReady/1011'],
    ['Microsoft.CPlat.Core.LinuxPatchExtension', 'ProvisioningState/succeeded'],
    ['Microsoft.Azure.AzureDefenderForServers.MDE.Linux', 'ProvisioningState/succeeded'],
    ['Microsoft.CPlat.Core.RunCommandLinux', 'ProvisioningState/succeeded']
  ]
});

/** The command demi-run would receive on the VM: the `--scripts` payload with one quoting level removed. */
function innerOf(payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-payload-'));
  const stub = path.join(dir, 'demi-run');
  const captured = path.join(dir, 'inner.sh');
  fs.writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s' "$1" > ${captured}\n`, { mode: 0o755 });
  const unwrap = spawnSync('bash', ['-c', payload.replace('sudo -u demi /usr/local/bin/demi-run', stub)],
    { encoding: 'utf8' });
  const inner = fs.existsSync(captured) ? fs.readFileSync(captured, 'utf8') : '';
  fs.rmSync(dir, { recursive: true, force: true });
  assert.strictEqual(unwrap.status, 0, unwrap.stderr);
  return inner;
}

/** Runs an unwrapped command here, in a temp dir standing in for the devbox checkout. */
function runInner(inner) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-checkout-'));
  const res = spawnSync('bash', ['-c', inner.replace('cd /opt/eagle-demi ',`cd ${dir} `)], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return res;
}

/** Runs the script with DEVBOX_RUNNER set to a throwaway wrapper whose body is `body`. */
function withRunner(body, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demi-runner-'));
  const runner = path.join(dir, 'runner');
  fs.writeFileSync(runner, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const r = run(args, { env: { DEVBOX_RUNNER: runner } });
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

const creates = (calls) => calls.filter(c => c.startsWith('role assignment create'));
const deletes = (calls) => calls.filter(c => c.startsWith('role assignment delete'));

/**
 * The steps one payload carries, in the order the devbox runs them. A call is several steps now, so
 * a run reads as the flattened list of everything it did.
 */
const phases = (c) => {
  const out = [];
  if (c.includes('--check')) out.push('check');
  else if (c.includes('apply-search-definitions.js --live')) out.push('index');
  else if (c.includes('apply-search-definitions.js')) out.push('dry');
  if (c.includes('put-search-datasources.js')) out.push('datasource');
  if (c.includes('reset-and-run-indexers.js')) out.push('indexers');
  return out.length ? out : ['other'];
};

const order = (r) => r.remote.flatMap(phases);
const indexerPayload = (r) => r.payloads.find(p => p.includes('reset-and-run-indexers.js'));

module.exports = {
  SCRIPT, TEST_SUB, PROD_SUB, PROD_IV, run, iv, innerOf, runInner, withRunner, creates, deletes, order,
  indexerPayload
};
