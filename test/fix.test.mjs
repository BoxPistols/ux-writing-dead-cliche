// 決定論的修正 (fix) とカスタム辞書の検証。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAllRules, loadCustomRules, validateCustomPattern } from '../src/load-rules.mjs';
import { check, applyFixes, maskMarkdownCode } from '../src/engine.mjs';

const rules = loadAllRules();
const fixable = rules.filter((r) => r.fix !== undefined);

test('fix を持つルールが存在する', () => {
  assert.ok(fixable.length >= 6, `fixable: ${fixable.length}`);
});

for (const r of fixable) {
  test(`fix の往復: ${r.id}`, () => {
    for (const bad of r.examples.bad) {
      const { text: fixed, applied } = applyFixes(bad, [r]);
      assert.ok(applied.length >= 1, `fix が適用されない: ${bad}`);
      assert.notEqual(fixed, bad, '本文が変わっていない');
      assert.equal(check(fixed, [r]).length, 0, `fix 後も検出が残る: ${fixed}`);
    }
  });
}

test('fix はコードフェンス内に触れない', () => {
  const md = '入力して下さい。\n```\n入力して下さい。\n```\n';
  const { text: fixed } = applyFixes(md, fixable, { maskedText: maskMarkdownCode(md) });
  assert.match(fixed, /^入力してください。/);
  assert.match(fixed, /```\n入力して下さい。\n```/, 'コードフェンス内が書き換えられた');
});

test('囲みの記法の名前と題の間のスペースは、検出もfixもしない', () => {
  const rule = rules.filter((r) => r.id === 'formatting/jp-en-space');
  const md = ':::details クイズ: 正しいものはどれか\nClaude Code の設定です。\n:::\n';
  const found = check(md, rule);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0].line, 2);
  // スペースを削ると囲みにならず、本文がそのまま出る
  assert.equal(applyFixes(md, rule).text, ':::details クイズ: 正しいものはどれか\nClaude Codeの設定です。\n:::\n');
});

test('カスタム辞書: surface は常に読み込まれ、検出される', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-'));
  fs.writeFileSync(path.join(dir, 'custom.yml'), `
- id: custom/internal-codename
  surface: ['ProjectPhoenix']
  why: 社外秘のコードネーム。
  ask: 正式名称に置き換える。
`);
  const rc = { _dir: dir, customRules: ['custom.yml'] };
  const custom = loadCustomRules(rc, { warn: () => {} });
  assert.equal(custom.length, 1);
  assert.equal(custom[0].severity, 'error');
  assert.equal(check('発表資料に ProjectPhoenix と書かないでください。', custom).length, 1);
});

test('カスタム辞書: pattern は trustCustomPatterns なしでは無効', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-'));
  fs.writeFileSync(path.join(dir, 'custom.yml'), `
- id: custom/pat
  pattern: '危険な.{1,5}表現'
`);
  const warns = [];
  const noTrust = loadCustomRules({ _dir: dir, customRules: ['custom.yml'] }, { warn: (m) => warns.push(m) });
  assert.equal(noTrust.length, 0, 'pattern だけのルールは落ちるべき');
  assert.ok(warns.some((w) => w.includes('trustCustomPatterns')));
  const trusted = loadCustomRules({ _dir: dir, customRules: ['custom.yml'], trustCustomPatterns: true }, { warn: () => {} });
  assert.equal(trusted.length, 1);
});

test('カスタム辞書: 危険・不正なパターンは trust があっても拒否される', () => {
  assert.equal(validateCustomPattern('(a+)+b').ok, false, '量指定子の入れ子');
  assert.equal(validateCustomPattern('x'.repeat(201)).ok, false, '長すぎる');
  assert.equal(validateCustomPattern('(未閉鎖').ok, false, 'コンパイル不能');
  assert.equal(validateCustomPattern('普通の(表現|言い回し)').ok, true);
});

test('カスタム辞書: id が custom/ で始まらないものは拒否される', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-'));
  fs.writeFileSync(path.join(dir, 'custom.yml'), `
- id: metaphor/injected
  surface: ['乗っ取り']
`);
  const out = loadCustomRules({ _dir: dir, customRules: ['custom.yml'] }, { warn: () => {} });
  assert.equal(out.length, 0);
});

test('rc の disable と overrides がルール列に適用される', async () => {
  const { applyRcRuleConfig } = await import('../src/load-rules.mjs');
  const base = rules.filter((r) => ['formatting/jp-en-space', 'metaphor/compass'].includes(r.id));
  const out = applyRcRuleConfig(base, {
    disable: ['formatting/jp-en-space'],
    overrides: { 'metaphor/compass': 'info' },
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'metaphor/compass');
  assert.equal(out[0].severity, 'info');
  assert.equal(applyRcRuleConfig(base, null).length, 2);
});

test('フックはerrorとwarnで止まり、infoだけでは止まらない', async () => {
  const { execSync, spawnSync } = await import('node:child_process');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-sev-'));
  const runHook = (file, session) => spawnSync('node', ['src/cli.mjs', 'claude-hook'], {
    input: JSON.stringify({ session_id: session, tool_input: { file_path: file } }),
    encoding: 'utf8',
  });
  const infoFile = path.join(dir, 'info.md');
  fs.writeFileSync(infoFile, 'まさにそのとおりでした。\n');
  assert.equal(runHook(infoFile, 'sevtest-a').status, 0, 'infoのみで止まった');
  const warnFile = path.join(dir, 'warn.md');
  fs.writeFileSync(warnFile, '生産性が劇的に向上します。\n');
  const r = runHook(warnFile, 'sevtest-b');
  assert.equal(r.status, 2, 'warnで止まらなかった');
  assert.match(r.stderr, /劇的に/);
});

test('フックはgitで追跡しているファイルの変更した行だけを検査する', async () => {
  const { spawnSync, execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-diff-'));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  const f = path.join(dir, 'doc.md');
  fs.writeFileSync(f, '生産性が劇的に向上します。\n');
  git('add', 'doc.md');
  git('commit', '-qm', 'init');
  const runHook = (session, env = {}) => spawnSync('node', ['src/cli.mjs', 'claude-hook'], {
    input: JSON.stringify({ session_id: session, tool_input: { file_path: f } }),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  // 既存行の違反だけなら止めない
  fs.appendFileSync(f, '手順を追記した。\n');
  assert.equal(runHook('diff-a').status, 0, '既存行の違反で止まった');
  // 追加した行の違反は止め、既存行の違反は報告しない
  fs.appendFileSync(f, '体験が飛躍的に向上します。\n');
  const r = runHook('diff-b');
  assert.equal(r.status, 2, '追加した行の違反で止まらなかった');
  assert.match(r.stderr, /飛躍的に/);
  assert.doesNotMatch(r.stderr, /劇的に/);
  // DEAD_CLICHE_HOOK_ALL=1 ならファイル全体を検査する
  assert.match(runHook('diff-c', { DEAD_CLICHE_HOOK_ALL: '1' }).stderr, /劇的に/);
  // 追跡していないファイルは全体を検査する
  const u = path.join(dir, 'new.md');
  fs.writeFileSync(u, '生産性が劇的に向上します。\n');
  const ru = spawnSync('node', ['src/cli.mjs', 'claude-hook'], {
    input: JSON.stringify({ session_id: 'diff-d', tool_input: { file_path: u } }),
    encoding: 'utf8',
  });
  assert.equal(ru.status, 2, '追跡外のファイルが検査されなかった');
});

test('check は既定でwarn以上をexit 1にし、--fail-on error で従来挙動になる', async () => {
  const { spawnSync } = await import('node:child_process');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-fail-'));
  const f = path.join(dir, 'w.md');
  fs.writeFileSync(f, '生産性が劇的に向上します。\n'); // warnのみ
  assert.equal(spawnSync('node', ['src/cli.mjs', 'check', f], { encoding: 'utf8' }).status, 1);
  assert.equal(spawnSync('node', ['src/cli.mjs', 'check', f, '--fail-on', 'error'], { encoding: 'utf8' }).status, 0);
});

test('fixはコードフェンス内を絶対に書き換えない (全fixableルールで確認)', () => {
  const inside = [
    '入力して下さい。',
    '保存が失敗しました。',
    '削除することができます。',
    'すごい！！',
    'Claude Code の設定',
  ];
  const md = `本文です。\n\`\`\`\n${inside.join('\n')}\n\`\`\`\n`;
  const { text: fixed, applied } = applyFixes(md, fixable, { maskedText: maskMarkdownCode(md) });
  assert.equal(applied.length, 0, `フェンス内が置換された: ${JSON.stringify(applied)}`);
  assert.equal(fixed, md);
  for (const line of inside) assert.ok(fixed.includes(line), `フェンス内の行が変化した: ${line}`);
});

test('--strict は info でも exit 1 にし、JSON は severity の内訳を返す', async () => {
  const { spawnSync } = await import('node:child_process');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-strict-'));
  const f = path.join(dir, 'i.md');
  fs.writeFileSync(f, 'まさにそのとおりでした。\n'); // info のみ
  assert.equal(spawnSync('node', ['src/cli.mjs', 'check', f], { encoding: 'utf8' }).status, 0, '既定でinfoは落とさない');
  assert.equal(spawnSync('node', ['src/cli.mjs', 'check', f, '--strict'], { encoding: 'utf8' }).status, 1, '--strictでinfoが落ちない');
  const out = spawnSync('node', ['src/cli.mjs', 'check', f, '--format', 'json'], { encoding: 'utf8' }).stdout;
  const json = JSON.parse(out);
  assert.deepEqual(Object.keys(json).sort(), ['counts', 'errors', 'results', 'total']);
  assert.equal(json.counts.info, 1);
  assert.equal(json.counts.error + json.counts.warn, 0);
});

test('同じ編集に対してフックが同時に2回起動されても、検査を返すのは1回だけ', async () => {
  const { spawn } = await import('node:child_process');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-dedup-'));
  const f = path.join(dir, 'doc.md');
  fs.writeFileSync(f, '生産性が劇的に向上します。\n');
  const input = JSON.stringify({ session_id: `dedup-${Date.now()}`, tool_input: { file_path: f } });
  const runHook = () => new Promise((resolve) => {
    const p = spawn('node', ['src/cli.mjs', 'claude-hook']);
    p.on('close', (code) => resolve(code));
    p.stdin.end(input);
  });
  const codes = await Promise.all([runHook(), runHook(), runHook()]);
  assert.deepEqual(codes.sort(), [0, 0, 2], `終了コード: ${codes}`);
});
