"""
用 GitHub Git Data API 推送本地 HEAD 到远程 master（绕过 git https 代理 502/schannel 问题）。
保持线性历史：以远程当前 master 为 parent，上传本地相对父提交变更的 blob，
构造 tree 与 commit，最后更新 ref。PAT 从命令行参数传入（不落盘）。
用法：python tools/push_commit_api.py <PAT> <本地HEAD> <远程master-sha> [本地基准commit]

说明：远程 commit 因提交时区不同，hash 常与本地同 tree 的提交不同（本地可能
没有远程 hash 对象）。第 4 个参数「本地基准」用于 git diff / base_tree（须与
远程 master 同 tree），默认等于 REMOTE_HEAD。REMOTE_HEAD 仅用于核对远程 master
与作为新 commit 的 parent。
"""
import sys, json, base64, urllib.request, urllib.error

PAT = sys.argv[1]
LOCAL_HEAD = sys.argv[2]
REMOTE_HEAD = sys.argv[3]
LOCAL_BASE = sys.argv[4] if len(sys.argv) > 4 else REMOTE_HEAD
OWNER, REPO = 'zhangbaohpu', 'fanshenmeshe-snake'
API = 'https://api.github.com/repos/%s/%s' % (OWNER, REPO)


def api(method, path, body=None):
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header('Authorization', 'Bearer ' + PAT)
    req.add_header('Accept', 'application/vnd.github+json')
    req.add_header('User-Agent', 'push-script')
    if data is not None:
        req.add_header('Content-Type', 'application/json')
    last = None
    for _ in range(6):
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                return json.loads(r.read().decode('utf-8'))
        except urllib.error.HTTPError as e:
            raise RuntimeError('HTTP %s %s: %s' % (e.code, path, e.read().decode('utf-8')[:300]))
        except Exception as e:
            last = e
    raise RuntimeError('network fail %s: %s' % (path, last))


def git(*args):
    import subprocess
    return subprocess.check_output(['git'] + list(args), cwd='.').decode('utf-8').strip()


# 1. 确认远程 master 当前 sha 与预期一致
ref = api('GET', '/git/ref/heads/master')
cur = ref['object']['sha']
assert cur == REMOTE_HEAD, '远程 master 已变化：预期 %s 实际 %s' % (REMOTE_HEAD, cur)
print('远程 master =', cur)

# 2. 收集本地相对父提交的变更文件（含模式）
# 用 LOCAL_BASE（本地同 tree 的基准提交）做 diff/base_tree，避开远程 hash 本地不存在的问题
changed = git('diff', '--name-only', LOCAL_BASE, LOCAL_HEAD).splitlines()
changed = [c for c in changed if c]
base_tree = git('rev-parse', LOCAL_BASE + '^{tree}')
print('基树 =', base_tree, '变更文件数 =', len(changed))

# 3. 上传每个变更文件为 blob，构造 tree 条目
# 关键：必须从【本地 commit 里的 blob】读原始字节，而不是工作区文件。
# 工作区文件可能是 CRLF 行尾（Windows），而 git commit 存的是规范化后的 LF；
# 若读工作区字节，推上去的 tree 会与本地 commit tree 不一致（拉取后变脏）。
def blob_bytes(commit, path):
    import subprocess
    oid = subprocess.check_output(['git', 'rev-parse', commit + ':' + path], cwd='.').decode().strip()
    return subprocess.check_output(['git', 'cat-file', 'blob', oid], cwd='.')

tree_entries = []
for p in changed:
    content = blob_bytes(LOCAL_HEAD, p)
    b = api('POST', '/git/blobs', {
        'content': base64.b64encode(content).decode('ascii'),
        'encoding': 'base64'
    })
    # 从本地 git 取文件模式（100644 / 100755）
    mode = git('ls-tree', LOCAL_HEAD, '--', p).split()[0]
    tree_entries.append({'path': p, 'mode': mode, 'type': 'blob', 'sha': b['sha']})
    print('  blob', p, b['sha'][:10])

# 4. 基于基树构造新 tree
new_tree = api('POST', '/git/trees', {'base_tree': base_tree, 'tree': tree_entries})
print('新 tree =', new_tree['sha'])

# 5. 创建 commit（parent = 远程 master）
msg = git('log', '-1', '--format=%B', LOCAL_HEAD)
commit = api('POST', '/git/commits', {
    'message': msg,
    'tree': new_tree['sha'],
    'parents': [cur]
})
print('新 commit =', commit['sha'])

# 6. 更新 master ref
api('PATCH', '/git/refs/heads/master', {'sha': commit['sha'], 'force': False})
print('远程 master 已更新为', commit['sha'])
