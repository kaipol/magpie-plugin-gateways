import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openBrowserSession } from "../browser.mjs"

test("每次登录使用空白 profile，关闭后只清理本次目录", async () => {
  const root = mkdtempSync(join(tmpdir(), "xingchi-isolation-test-"))
  const previousBrowser = process.env.XINGCHI_BROWSER
  const sessions = []
  // 用当前运行时充当会立即退出的进程，只验证目录分配和关闭，不打开真实浏览器。
  process.env.XINGCHI_BROWSER = process.execPath
  const oldState = join(root, "old-account-state")
  writeFileSync(oldState, "previous-account")
  try {
    sessions.push(await openBrowserSession("https://xingchiapi.com/login", { profileDir: root }))
    sessions.push(await openBrowserSession("https://xingchiapi.com/login", { profileDir: root }))
    const [first, second] = sessions
    expect(first.profilePath).not.toBe(root)
    expect(second.profilePath).not.toBe(first.profilePath)
    expect(dirname(first.profilePath)).toBe(root)
    expect(dirname(second.profilePath)).toBe(root)
    expect(readdirSync(first.profilePath)).toEqual([])
    expect(readdirSync(second.profilePath)).toEqual([])
    writeFileSync(join(first.profilePath, "new-account-state"), "account-a")
    expect(readdirSync(second.profilePath)).toEqual([])

    await first.close()
    await first.close()
    expect(existsSync(first.profilePath)).toBe(false)
    expect(existsSync(second.profilePath)).toBe(true)
    expect(readFileSync(oldState, "utf8")).toBe("previous-account")
    await second.close()
    expect(existsSync(second.profilePath)).toBe(false)
    expect(readFileSync(oldState, "utf8")).toBe("previous-account")
  } finally {
    await Promise.all(sessions.map(session => session.close()))
    if (previousBrowser === undefined) delete process.env.XINGCHI_BROWSER
    else process.env.XINGCHI_BROWSER = previousBrowser
    rmSync(root, { recursive: true, force: true })
  }
}, 30000)
