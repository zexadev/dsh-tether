// 这组测试脚本共用的路径和端口。
// 产出(截图、临时数据、浏览器的用户目录)都放在仓库根的 tmp_* 目录里,被 .gitignore 忽略。
import { fileURLToPath } from 'node:url'

/** 仓库根,正斜杠、带结尾的斜杠 */
export const ROOT = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/')
export const TEST = ROOT + 'scripts/app-test/'
/** 截图和生成的页面 */
export const OUT = ROOT + 'tmp_test_out/'
/** 真后端那几组的临时数据(sidecar 的数据目录、WebView 的用户目录)。
 *  目录名里的 tmp_e2e 不能改:清理测试进程时就是按命令行里带不带这几个字认的(见 e2e-lib.mjs 的 killStray) */
export const WORK = ROOT + 'tmp_e2e/'
/** 测试用的静态服务(serve.mjs);sidecar 的代理目标也指到它 */
export const PORT = Number(process.env.APP_TEST_PORT || 8099)
export const ORIGIN = 'http://127.0.0.1:' + PORT
export const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
/** 安卓 SDK(模拟器那几组用) */
export const ANDROID_SDK = (process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || 'D:/Android/sdk').replaceAll('\\', '/')
