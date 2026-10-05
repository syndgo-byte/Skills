"""Antigravity PreInvocation hook: model advice, context warning (80k), and automatic handoff (200k).

Matches Claude Code's token-router behavior:
- Tracks active context size relative to the last compaction/handoff offset (`offset_bytes`) so
  already-compacted history does not keep triggering 200k alarms.
- At 80k tokens: warns once and shows a Windows toast notification.
- At 200k tokens: injects the automatic 4-step handoff + snapshot backup instruction (matching
  Claude Code's `handoff.js`) and resets the baseline offset once handoff is triggered.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

for stream in (sys.stdin, sys.stdout, sys.stderr):
    if hasattr(stream, 'reconfigure'):
        stream.reconfigure(encoding='utf-8')

ROOT_DIR = Path(__file__).resolve().parents[1]
CLAUDE_DIR = ROOT_DIR.parent / 'claude'
CONFIG = json.loads((ROOT_DIR / 'config.json').read_text(encoding='utf-8-sig'))
STATE = Path(os.environ.get('TOKEN_ROUTER_STATE_DIR', str(Path.home() / '.gemini' / 'token-router')))
TAIL_BYTES = 2 * 1024 * 1024
CHARS_PER_TOKEN = 3  # rough: mixed Korean/English text


def toast(title: str, text: str) -> None:
    """Show Windows balloon notification matching Claude Code's handoff.js."""
    if sys.platform != 'win32':
        return
    try:
        claude_state_file = Path.home() / '.claude' / 'token-router' / 'state.json'
        if claude_state_file.exists():
            st = json.loads(claude_state_file.read_text(encoding='utf-8'))
            if st.get('toast') is False:
                return
    except Exception:
        pass

    q = lambda s: str(s).replace("'", "''")
    ps = (
        "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; "
        "$n = New-Object System.Windows.Forms.NotifyIcon; "
        "$n.Icon = [System.Drawing.SystemIcons]::Warning; $n.Visible = $true; "
        f"$n.ShowBalloonTip(10000, '{q(title)}', '{q(text)}', [System.Windows.Forms.ToolTipIcon]::Warning); "
        "[System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Seconds 11; $n.Dispose()"
    )
    try:
        subprocess.Popen(
            ['powershell.exe', '-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
             stdin=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000)
            | getattr(subprocess, 'DETACHED_PROCESS', 0x00000008),
        )
    except Exception:
        pass


def tier_of(task: str) -> str:
    if re.search(r'설계|아키텍처|보안|취약|원인|디버깅|대규모|race condition|architecture|security|root cause|debug', task, re.I):
        return 'complex'
    if re.search(r'구현|추가|만들|테스트|변환|리팩터|수정|고쳐|버그|implement|build|test|refactor|fix|bug', task, re.I):
        return 'standard'
    if re.search(r'목록|검색|오타|번역|요약|list|search|typo|translate|summari', task, re.I):
        return 'light'
    return 'standard'


def read_transcript(path: str, offset_bytes: int = 0):
    """Return (last user request text, active context tokens since offset_bytes, total byte size)."""
    try:
        size = os.path.getsize(path)
        with open(path, 'rb') as f:
            f.seek(max(0, size - TAIL_BYTES))
            data = f.read()
    except OSError:
        return '', None, 0
    last = ''
    for line in data.splitlines():
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if row.get('type') == 'USER_INPUT' and row.get('content'):
            last = row['content']
    match = re.search(r'<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>', last, re.S)
    user_text = match.group(1) if match else last
    if offset_bytes < 0 or offset_bytes > size:
        offset_bytes = 0
    active_bytes = max(0, size - offset_bytes)
    return user_text, active_bytes // CHARS_PER_TOKEN, size


def handoff_steps(tokens: int, limit: int, workspace_paths: list) -> str:
    """Build automatic handoff instruction matching Claude Code's handoff.js."""
    stamp = time.strftime('%m%d-%H%M')
    handoff_name = f'handoff-{stamp}.md'
    project = workspace_paths[0] if workspace_paths else 'D:/Antigravity_handoff'
    handoff_dir = Path(project) / '.handoff' if Path(project).anchor != str(Path(project)) else Path('D:/Antigravity_handoff')
    target = str((handoff_dir / handoff_name)).replace('\\', '/')
    snapshot_script = str((ROOT_DIR / 'scripts' / 'snapshot.js')).replace('\\', '/')
    if not Path(snapshot_script).exists():
        snapshot_script = str((CLAUDE_DIR / 'snapshot.js')).replace('\\', '/')

    k = round(tokens / 1000)
    lim_k = round(limit / 1000)
    return (
        f"[token-router] 맥락이 약 {k}k 토큰으로 handoff 기준({lim_k}k)을 넘었다. "
        "1) 하던 단위 작업만 마무리해 파일과 테스트를 온전한 상태로 둬라(편집 중간에 멈추지 말 것). 새 파일을 크게 읽거나 긴 출력을 내지 마라. "
        f"2) 수정한 프로젝트 폴더가 있으면 `node \"{snapshot_script}\" \"<프로젝트폴더>\"`를 실행해 바뀐 파일을 백업하라. "
        f"3) `{target}`를 token-router 양식(목표 / 완료된 작업 / 다음 진행 단계 / 관련 파일 / 미완료·주의)대로 작성하라. "
        "4) 작성 후에는 하던 작업을 이어가라. (Antigravity 컨텍스트 요약 및 토큰 카운터 기준점이 현재 위치로 자동 리셋되었다.)"
    )


def advise(event: dict, state: dict):
    """Generate model routing, 80k warning, and 200k automatic handoff instructions."""
    offset_bytes = int(state.get('offset_bytes') or 0)
    task, tokens, size = read_transcript(event.get('transcriptPath') or '', offset_bytes)
    messages = []

    # Allow manual reset command in prompt
    if task and re.search(r'^\s*(/compact|/clear|토큰\s*리셋|token\s*reset)\s*$', task, re.I):
        state['offset_bytes'] = size
        state['warned80'] = False
        state['warned200'] = False
        return ['[Token Router] 컨텍스트 토큰 카운터가 0k로 리셋되었습니다.'], 0, size

    model = str(event.get('modelName') or '')
    if task and model and model != 'auto':
        tier = tier_of(task)
        target = CONFIG['models'][tier]
        digest = hashlib.sha256(task.encode()).hexdigest()[:12]
        if model != target['model'] and state.get('advised') != digest:
            state['advised'] = digest
            messages.append(
                f"[Token Router] 이 작업은 '{tier}' 난도로 보입니다. 현재 모델 {model} → 권장 "
                f"{target['model']} (effort {target['effort']}). 사용자에게 모델 변경을 한 줄로 안내하세요."
            )

    warn_limit = int(CONFIG.get('context_warning', 80000))
    handoff_limit = int(CONFIG.get('context_handoff', 200000))

    if tokens is not None:
        if tokens >= handoff_limit and not state.get('warned200'):
            state['warned200'] = True
            state['offset_bytes'] = size  # Reset baseline after forcing handoff so it doesn't loop forever
            state['warned80'] = False
            k = tokens // 1000
            toast('token-router: 인수인계 작성 중', f'Antigravity 맥락 약 {k}k 토큰 — 자동 handoff 작성')
            messages.append(handoff_steps(tokens, handoff_limit, event.get('workspacePaths') or []))
        elif tokens >= warn_limit and not state.get('warned80'):
            state['warned80'] = True
            k = tokens // 1000
            toast('token-router: 대화가 길어졌습니다', f'Antigravity 맥락 약 {k}k 토큰 (경고 {warn_limit // 1000}k)')
            messages.append(
                f"⚠ [Token Router] 대화 맥락 약 {k}k 토큰 (경고 기준 {warn_limit // 1000}k). "
                f"{handoff_limit // 1000}k 도달 시 자동으로 인수인계(handoff) 파일을 작성하고 카운터를 리셋합니다."
            )

    return messages, tokens, size


def reset_all():
    """Reset all Antigravity token-router state files."""
    if not STATE.exists():
        return 0
    count = 0
    for f in STATE.glob('*.json'):
        try:
            f.unlink()
            count += 1
        except OSError:
            pass
    return count


def main():
    if len(sys.argv) > 1 and sys.argv[1] in ('reset', '--reset'):
        n = reset_all()
        print(f'Antigravity token-router 상태 초기화 완료 ({n}개 세션)')
        return

    event = json.load(sys.stdin)
    out = {}
    if event.get('conversationId'):
        STATE.mkdir(parents=True, exist_ok=True)
        file = STATE / (re.sub(r'[^0-9a-zA-Z-]', '', str(event['conversationId'])) + '.json')
        try:
            state = json.loads(file.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            state = {}
        messages, tokens, size = advise(event, state)
        state.update(
            model=event.get('modelName'),
            approx_tokens=tokens,
            total_bytes=size,
            updated=time.time(),
        )
        file.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')
        if messages:
            out = {'injectSteps': [{'ephemeralMessage': m} for m in messages]}
    print(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:  # a hook must never break the agent loop
        print('{}')
        print(f'token-router hook: {exc}', file=sys.stderr)
