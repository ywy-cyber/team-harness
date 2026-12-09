import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';

export async function staticTests(stage, test, root) {
  if (!['all', 'P7', 'P8'].includes(stage)) return;
  await test('静态 JS语法、HTML唯一ID/资源、无外部加载、限定范围空白', () => {
    const skip = new Set(['node_modules', '.next', 'out', 'data', '.git']);
    const visit = directory => fs.readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
      const filename = path.join(directory, entry.name);
      return entry.isDirectory() ? (skip.has(entry.name) ? [] : visit(filename)) : [filename];
    });
    const files = ['src', 'tests', 'configs', 'contracts', 'scripts']
      .flatMap(directory => visit(path.join(root, directory)));
    for (const filename of files) {
      if (/\.(mjs|js)$/.test(filename)) execFileSync(process.execPath, ['--check', filename], {encoding: 'utf8'});
      if (filename.endsWith('.json')) JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (/\.(mjs|js|css|html|json)$/.test(filename)) assert(!/[ \t]+$/m.test(fs.readFileSync(filename, 'utf8')),
        `${filename}有尾随空白`);
    }
    const web = path.join(root, 'src/interfaces/web');
    const registry = JSON.parse(fs.readFileSync(path.join(web, 'components.json'), 'utf8'));
    assert.equal(registry.registries?.['@magicui'], 'https://magicui.design/r/{name}.json');
    const page = fs.readFileSync(path.join(web, 'app/page.tsx'), 'utf8');
    assert(page.includes('HarnessConsole'));
    const consoleSource = fs.readFileSync(path.join(web, 'components/harness/harness-console.tsx'), 'utf8');
    assert(consoleSource.includes('工作交互流'));
    assert(!consoleSource.includes('id="modal"'));
    const built = path.join(web, 'out/index.html');
    if (fs.existsSync(built)) {
      const html = fs.readFileSync(built, 'utf8');
      assert(html.includes('Agent Team'), '静态产物缺少界面标题');
      for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
        assert(!/^(https?:)?\/\//.test(match[1]), '页面不加载外部资源');
      }
      const result = execFileSync('/usr/bin/python3', ['-c',
        'from html.parser import HTMLParser\nimport sys\nclass Check(HTMLParser):\n def error(self, message): raise ValueError(message)\np=Check(convert_charrefs=True)\np.feed(sys.stdin.read())\np.close()\nprint("HTML parsed")'],
      {input: html, encoding: 'utf8'});
      assert(result.includes('HTML parsed'));
    }
  });
}
