import { uninstallPlugin } from '../lib/lifecycle.mjs';

const [major, minor] = process.versions.node.split('.').map(Number);
try {
  if (major < 22 || (major === 22 && minor < 13)) throw Error('需要 Node.js 22.13 或更高版本');
  const args = process.argv.slice(2);
  const homeIndex = args.indexOf('--home');
  const purge = !args.includes('--keep-data');
  const result = await uninstallPlugin({
    home: homeIndex >= 0 ? args[homeIndex + 1] : undefined,
    purge
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(result));
  } else {
    console.log('已卸载 Agy Persistent。');
    if (result.lockedPaths?.length) {
      console.log('部分正在占用的文件将在关闭 Antigravity 后完全释放：' + result.lockedPaths.join(', '));
    }
  }
} catch (error) {
  console.error('卸载失败：' + error.message);
  process.exitCode = 1;
}
