import { accessSync, constants as fsConstants } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPlugin } from '../lib/lifecycle.mjs';
import { isWslEnvironment } from '../lib/wsl.mjs';

const hasStandardPosixNode = () =>
  ['/usr/local/bin/node', '/usr/bin/node', '/bin/node'].some(p => {
    try { accessSync(p, fsConstants.X_OK); return true; } catch { return false; }
  });

const [major, minor] = process.versions.node.split('.').map(Number);
try {
  if (major < 22 || (major === 22 && minor < 13)) throw Error('需要 Node.js 22.13 或更高版本');
  const args = process.argv.slice(2);
  const homeIndex = args.indexOf('--home');
  const skipConfig = args.includes('--skip-config');
  const result = await installPlugin({
    source: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    home: homeIndex >= 0 ? args[homeIndex + 1] : undefined,
    registerConfig: !skipConfig
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`已安装 Agy Persistent ${result.version}`);
    if (result.configRegistered === false) {
      console.log('提示：受当前终端沙箱限制未自动写入启用状态，请在 Antigravity 的 Customizations -> Agy Persistent 页面手动开启插件。');
    } else {
      console.log('如果客户端已在带调试端口的状态下运行，插件会自动就绪；否则请重新打开一次 Antigravity。');
    }
    if (result.sidecarNodeWarning) {
      console.log(`警告：${result.sidecarNodeWarning}`);
    }
    if (isWslEnvironment() && !/^\/(?:usr\/local\/bin|usr\/bin|bin)\//.test(process.execPath) && !hasStandardPosixNode()) {
      console.log(`WSL2 提示：当前 Node.js 位于 ${process.execPath}。建议执行：sudo ln -sf "${process.execPath}" /usr/local/bin/node`);
    }
  }
} catch (error) {
  console.error('安装失败：' + error.message);
  process.exitCode = 1;
}
