import { beforeEach, describe, expect, test } from "bun:test"
import { HOME_WORKSPACE_ID, newWorkspaceTab, sessionBrowserTabs, useShell } from "../src/features/shell/shellStore"

/**
 * The browser column is the window's, but what it shows is the session's: a page
 * opened in one conversation must not follow the reader into another session —
 * or another project. Native views outlive the strip, so another session's pages
 * are only hidden, never closed, and are back as they were on the next visit.
 */
const shell = () => useShell.getState()
const session = "ws-a"
const other = "ws-b"
let workspaces = { a: newWorkspaceTab("/repo", "c1"), b: newWorkspaceTab("/other", "c2") }

beforeEach(() => {
  workspaces = { a: newWorkspaceTab("/repo", "c1"), b: newWorkspaceTab("/other", "c2") }
  workspaces.a.id = session
  workspaces.b.id = other
  useShell.setState({
    workspaces: [workspaces.a, workspaces.b],
    activeWorkspaceId: session,
    activeByProject: {},
    browserTabs: [],
    browserActiveBySession: {},
    browserOpen: false,
    browserAutoReveal: true,
    browserPip: null,
  })
})
const pages = (id: string) => sessionBrowserTabs(shell().browserTabs, id).map((tab) => tab.path)
const active = (id: string) => shell().browserActiveBySession[id] ?? null

describe("the browser column is per session", () => {
  test("switching sessions swaps the strip; the other session's page waits, alive", () => {
    const mine = shell().openBrowser("https://mine.example/docs")
    expect(shell().browserOpen).toBe(true)
    expect(pages(session)).toEqual([mine])
    expect(active(session)).toBe(mine)

    shell().activateWorkspace(other)
    // Nothing of the first session's is in front now; the page itself is untouched.
    expect(pages(other)).toEqual([])
    expect(shell().browserTabs.map((tab) => tab.path)).toEqual([mine])
    expect(shell().browserTabs[0].session).toBe(session)

    const theirs = shell().openBrowser("https://theirs.example/app")
    expect(pages(other)).toEqual([theirs])
    expect(pages(session)).toEqual([mine])
    expect(active(other)).toBe(theirs)

    shell().activateWorkspace(session)
    expect(active(session)).toBe(mine)
    expect(active(other)).toBe(theirs)
  })

  test("a run in a background session adds its page there and never pulls the reader over", () => {
    const mine = shell().openBrowser("https://mine.example/docs")
    // A run opening a page names the tab and its Pi session; the column it lands
    // in is resolved from that session, not from whatever is in front.
    const theirs = shell().openBrowser("https://theirs.example/app", { path: "browser:run1", session: other, scope: "sess-b" })
    expect(shell().browserTabs.find((tab) => tab.path === theirs)).toMatchObject({ session: other, scope: "sess-b", agent: true })
    expect(shell().browserActiveBySession[session]).toBe(mine)
    expect(active(other)).toBe(theirs)
    // The reader's column is still theirs, still on their page.
    expect(shell().browserOpen).toBe(true)

    // Collapsed by the reader: a background page does not reopen the column either.
    shell().setBrowserOpen(false)
    shell().openBrowser("https://theirs.example/next", { path: "browser:run2", session: other, scope: "sess-b" })
    expect(shell().browserOpen).toBe(false)
    expect(pages(other)).toEqual([theirs, "browser:run2"])
    expect(pages(session)).toEqual([mine])

    // Only the session in front may have its column opened for it — and after a
    // manual collapse even that waits for the reader (a run's page presents, it
    // does not insist), while a page the reader asked for opens it.
    shell().openBrowser("https://mine.example/next", { path: "browser:mine" })
    expect(shell().browserOpen).toBe(false)
    const asked = shell().openBrowser("https://mine.example/mine")
    expect(shell().browserOpen).toBe(true)
    expect(active(session)).toBe(asked)
  })

  test("a link lands beside its own conversation, never on another session's page", () => {
    const mine = shell().openLink("https://mine.example/docs")
    shell().activateWorkspace(other)
    // The other session has no page of its own: a link opens one here rather than
    // navigating a page that belongs to a different conversation.
    const theirs = shell().openLink("https://theirs.example/app")
    expect(theirs).not.toBe(mine)
    expect(shell().browserTabs.find((tab) => tab.path === theirs)?.session).toBe(other)
    expect(shell().browserTabs.find((tab) => tab.path === mine)?.url).toBe("https://mine.example/docs")
    expect(shell().openLink("https://theirs.example/next")).toBe(theirs)
  })

  test("closing a session closes its pages and only its pages", () => {
    const mine = shell().openBrowser("https://mine.example/docs")
    const theirs = shell().openBrowser("https://theirs.example/app", { session: other })
    shell().toggleBrowserPip(mine)
    shell().closeWorkspace(session)
    expect(shell().browserTabs.map((tab) => tab.path)).toEqual([theirs])
    expect(active(session)).toBeNull()
    expect(active(other)).toBe(theirs)
    expect(shell().browserPip).toBeNull()
  })

  test("close others / to the right / all stay within the session", () => {
    const first = shell().openBrowser("https://one.example")
    const theirs = shell().openBrowser("https://theirs.example", { session: other })
    const second = shell().openBrowser("https://two.example")
    expect(shell().browserTabs.map((tab) => tab.path)).toEqual([first, theirs, second])
    // "Others" keeps the clicked page and closes the rest of *its* strip.
    shell().closeBrowserTabs(first, "others")
    expect(pages(session)).toEqual([first])
    expect(pages(other)).toEqual([theirs])
    shell().closeBrowserTabs(first, "all")
    expect(pages(session)).toEqual([])
    expect(pages(other)).toEqual([theirs])
    expect(active(session)).toBeNull()
    expect(active(other)).toBe(theirs)
  })

  test("a page restored from the host rejoins the tab that opens its session", () => {
    // A frontend reload rebuilds the strip from nothing; the host hands back pages
    // that only know the Pi session they were opened under.
    useShell.setState({
      browserTabs: [
        { path: "browser:restored", url: "https://restored.example", scope: "sess-a" },
        { path: "browser:orphan", url: "https://orphan.example", scope: "sess-nobody" },
        { path: "browser:nowhere", url: "https://nowhere.example" },
        { path: "browser:early", url: "https://early.example", session },
      ],
    })
    const sessions: Record<string, string> = { c1: "sess-a", c2: "sess-b" }
    shell().attachBrowserScopes((connectionId) => sessions[connectionId])
    const byPath = Object.fromEntries(shell().browserTabs.map((tab) => [tab.path, tab]))
    expect(byPath["browser:restored"]).toMatchObject({ session, scope: "sess-a" })
    expect(active(session)).toBe("browser:restored")
    // A session nobody is on yet: the page waits, alive, until one is.
    expect(byPath["browser:orphan"]?.session).toBeUndefined()
    // A page the user opened before its session reported an id learns it now.
    expect(byPath["browser:early"]).toMatchObject({ session, scope: "sess-a" })
    // One with nothing to go by belongs nowhere anyone can see.
    expect(byPath["browser:nowhere"]).toBeUndefined()

    // The waiting page joins as soon as a tab is on its session.
    shell().attachBrowserScopes((connectionId) => ({ ...sessions, c2: "sess-nobody" })[connectionId])
    expect(shell().browserTabs.find((tab) => tab.path === "browser:orphan")?.session).toBe(other)
  })

  test("the home's pages follow it when it is promoted to a tab", () => {
    useShell.setState({ workspaces: [{ ...workspaces.a, id: HOME_WORKSPACE_ID }, workspaces.b], activeWorkspaceId: HOME_WORKSPACE_ID })
    const page = shell().openBrowser("https://home.example")
    const id = shell().promoteHomeWorkspace()
    expect(id).toBeTruthy()
    expect(shell().browserTabs[0]).toMatchObject({ path: page, session: id })
    expect(active(HOME_WORKSPACE_ID)).toBeNull()
    expect(shell().browserActiveBySession[id!]).toBe(page)
  })
})
