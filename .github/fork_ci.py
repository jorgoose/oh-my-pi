"""Mirror jorgoose's oh-my-pi PRs and link successful fork CI for the current head."""
import argparse
import json
import re
import subprocess
import sys
import time

OWNER = 'jorgoose'
FORK = f'{OWNER}/oh-my-pi'
UPSTREAM = 'can1357/oh-my-pi'
BASE = 'omp2'  # ci.yml's secondary pull_request target; dispatch uses private runners.
RUN_URL = f'https://github.com/{FORK}/actions/runs/'
LINK = re.compile(
    r'^\[Fork CI\]\(' + re.escape(RUN_URL) + r'\d+\) passed on `[0-9a-f]{11}`'
    r'(?: after rerunning the failed jobs?)?\.(?:\r?\n(?:\r?\n)?|$)', re.M
)
TIMING_FAILURES = {
    'test/tools/eval-timeout.test.ts': 'package install cut off by the cell timeout',
    'test/bash-tool-commands.test.ts': '[timed out after 1s]',
    'test/shell-process-worker.test.ts': 'Received: 130',
    'test/tools/read-pdf-screenshot-chromium.test.ts': 'Timed out rendering PDF page',
    'test/openai-codex-stream.test.ts': 'SSE fallback should not be called',
}


def gh(*args, data=None):
    output = subprocess.check_output(['gh', *args], timeout=60,
                                     input=json.dumps(data).encode() if data is not None else None)
    return json.loads(output) if output.strip() else None


def api(path, repo=FORK, method='GET', **fields):
    args = ['api', f'repos/{repo}/{path}']
    if method != 'GET':
        args += ['--method', method, '--input', '-']
    return gh(*args, data=fields if method != 'GET' else None)


def open_prs(repo, base):
    prs = gh('pr', 'list', '--repo', repo, '--author', OWNER, '--state', 'open',
             '--base', base, '--limit', '500', '--json',
             'number,author,headRepository,headRefName,headRefOid,title,body')
    return [p for p in prs if p['author']['login'] == OWNER and
            (p['headRepository'] or {}).get('nameWithOwner') == FORK and p['headRefName'] != BASE]


def publish_body(body, run):
    clean = LINK.sub('', body)
    if not run or run['conclusion'] != 'success':
        return clean
    newline = '\r\n' if '\r\n' in clean else '\n'
    note = ' after rerunning the failed job' if run['run_attempt'] > 1 else ''
    line = f"[Fork CI]({RUN_URL}{run['id']}) passed on `{run['head_sha'][:11]}`{note}."
    heading = re.search(r'^## Testing[ \t]*\r?\n(?:\r?\n)?', clean, re.M)
    if heading:
        i = heading.end()
        return clean[:i] + line + newline * 2 + clean[i:]
    # With no Testing section, keep the original body intact below a standalone link.
    return line + newline * 2 + clean


def matching_run(runs, pr, mirror):
    return max((r for r in runs if r['event'] == 'pull_request' and r['path'] == '.github/workflows/ci.yml'
                and r['head_sha'] == pr['headRefOid'] and r['head_branch'] == pr['headRefName']
                and (r['head_repository'] or {}).get('full_name') == FORK
                and any(p['number'] == mirror and p['base']['ref'] == BASE and
                        p['url'] == f'https://api.github.com/repos/{FORK}/pulls/{mirror}'
                        for p in r['pull_requests'])), key=lambda r: r['id'], default=None)


def known_timeout(log):
    plain = re.sub(r'\x1b\[[0-9;]*m', '', log)
    failures = re.findall(r'✗ (test/\S+\.test\.ts) > ([^\r\n]+)', plain)
    # Bun sometimes repeats the same failure under the next test file's heading.
    if len({title for _, title in failures}) != 1:
        return False
    path = failures[0][0]
    return path in TIMING_FAILURES and TIMING_FAILURES[path] in plain


def retryable(run):
    if run['conclusion'] != 'failure' or run['run_attempt'] != 1:
        return False
    jobs = api(f"actions/runs/{run['id']}/jobs?per_page=100")['jobs']
    failed = [j for j in jobs if j['conclusion'] == 'failure']
    if len(failed) != 1 or not failed[0]['name'].startswith(('Test coding-agent native/unit', 'Test TS workspace fast')):
        return False
    log = subprocess.check_output(['gh', 'api', '--allow-escape-sequences',
                                   f"repos/{FORK}/actions/jobs/{failed[0]['id']}/logs"], timeout=60)
    return known_timeout(log.decode(errors='replace'))


def sync_link(pr, run, apply):
    number = pr['number']
    body = publish_body(pr['body'], run)
    if body == pr['body']:
        return False
    print(f"#{number}: {'link green CI' if run and run['conclusion'] == 'success' else 'remove stale CI link'}")
    if apply:
        path = f'pulls/{number}'
        fresh = api(path, UPSTREAM)
        if (fresh['state'] != 'open' or fresh['user']['login'] != OWNER or fresh['base']['ref'] != 'main'
                or fresh['head']['sha'] != pr['headRefOid'] or (fresh['body'] or '') != pr['body']):
            print(f'#{number}: PR changed during sync; defer to next pass')
            return False
        updated = api(path, UPSTREAM, 'PATCH', body=body)
        if (updated['body'] or '') != body:
            raise RuntimeError(f'#{number}: GitHub did not save the expected description')
        time.sleep(1)
    return True


def reconcile(pr, mirrors, runs, apply):
    n, branch, sha = pr['number'], pr['headRefName'], pr['headRefOid']
    mirror = mirrors.get(branch)
    if not mirror:
        sync_link(pr, None, apply)
        print(f'#{n}: open fork mirror targeting {BASE}')
        if apply:
            api('pulls', method='POST', head=branch, base=BASE, title=f"[CI {n}] {pr['title']}"[:250],
                body=f'CI mirror for upstream PR {n}. Tests the existing source branch against `{BASE}` on this fork. Do not merge here.')
            time.sleep(1)
        return 'new'
    if mirror['headRefOid'] != sha:
        return 'head changed'
    run = matching_run(runs, pr, mirror['number'])
    if not run and len(runs) == 100:
        older = api(f'actions/workflows/ci.yml/runs?event=pull_request&head_sha={sha}&per_page=100')
        run = matching_run(older['workflow_runs'], pr, mirror['number'])
    changed = sync_link(pr, run, apply)
    if not run:
        print(f'#{n}: no matching run for {sha[:11]} on fork PR {mirror["number"]}')
        return 'waiting'
    if retryable(run):
        print(f"#{n}: retry known timing failure once: {RUN_URL}{run['id']}")
        if apply:
            api(f"actions/runs/{run['id']}/rerun-failed-jobs", method='POST')
        return 'retry'
    if run['conclusion'] == 'success':
        return 'linked' if changed else 'green'
    print(f"#{n}: {run['conclusion'] or run['status']} {RUN_URL}{run['id']}")
    return run['conclusion'] or 'running'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true', help='write changes; otherwise only preview')
    apply = parser.parse_args().apply
    if gh('api', 'user')['login'] != OWNER:
        sys.exit('Wrong GitHub account')
    prs = open_prs(UPSTREAM, 'main')
    mirrors = {p['headRefName']: p for p in open_prs(FORK, BASE)}
    if any(p['headRefName'] not in mirrors for p in prs):
        main_sha = api('git/ref/heads/main', UPSTREAM)['object']['sha']
        if api(f'git/ref/heads/{BASE}')['object']['sha'] != main_sha:
            print(f'Fast-forward {FORK}:{BASE} to {main_sha[:11]}')
            if apply:
                api(f'git/refs/heads/{BASE}', method='PATCH', sha=main_sha, force=False)
    runs = api('actions/workflows/ci.yml/runs?event=pull_request&per_page=100')['workflow_runs']
    counts = {}
    for pr in prs:
        try:
            result = reconcile(pr, mirrors, runs, apply)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            print(f"#{pr['number']}: {error}", file=sys.stderr)
            result = 'error'
        counts[result] = counts.get(result, 0) + 1
    print('Applied' if apply else 'Preview', len(prs), 'upstream PRs:', counts)
    return int('error' in counts)


if __name__ == '__main__':
    sys.exit(main())
