import { describe, expect, test } from 'bun:test'
import { applyGuiToolSelection, parseSessionMetadata, parseSuggestionText, readClassifierImages, suggestionConversation, suggestionFailure, suggestionUserText } from '../src-tauri/resources/gui-extension'
import { enableFastSearchTools, FAST_SEARCH_TOOLS } from '../src-tauri/resources/search-tools'
import { currentDateSection } from '../src-tauri/resources/current-date'
import { USER_COMMUNICATION_GUIDELINE, STEERING_GUIDELINE } from '../src-tauri/resources/steering'
import { addCodemodeTitleGuideline, CODEMODE_TITLE_GUIDELINE } from '../src-tauri/resources/codemode-title'
import { enableWebSearchTool, formatWebSearchResult, resolveWebSearchSettings, webSearchRequest, WEB_SEARCH_TOOL } from '../src-tauri/resources/web-search'

describe('agent-generated session metadata', () => {
  test('accepts compact titles and supported semantic icons', () => {
    expect(parseSessionMetadata('```json\n{"title":"修复启动竞态","icon":"bug"}\n```')).toEqual({title:'修复启动竞态',icon:'bug'})
  })

  test('uses the default icon for an unsupported model choice', () => {
    expect(parseSessionMetadata('{"title":"分析会话","icon":"made-up"}')).toEqual({title:'分析会话',icon:'message-square'})
  })
})

describe('composer prompt suggestion', () => {
  test('reads the <text></text> block the instruction asks for', () => {
    expect(parseSuggestionText('<text>异步的</text>')).toBe('异步的')
    expect(parseSuggestionText('  <text> 拆成  两个函数 </text>\n')).toBe('拆成 两个函数')
    // 空块 = 「这里没什么可续的」。
    expect(parseSuggestionText('<text></text>')).toBeNull()
    expect(parseSuggestionText('<text>   </text>')).toBeNull()
  })

  test('still accepts the shapes models fall back to', () => {
    // 小模型经常不套格式，直接把续写本身丢回来。
    expect(parseSuggestionText('改成异步的')).toBe('改成异步的')
    expect(parseSuggestionText('"改成异步的"')).toBe('改成异步的')
    expect(parseSuggestionText('{"text":"异步的"}')).toBe('异步的')
    // 合法的 JSON 但不是补全回答：不画。
    expect(parseSuggestionText('{"other":1}')).toBeNull()
    // 没有格式时只取第一行，后面的段落是解释。
    expect(parseSuggestionText('改成异步的\n\n这里我把它拆成两个函数。')).toBe('改成异步的')
  })

  test('an empty or over-long answer leaves no ghost text', () => {
    expect(parseSuggestionText('')).toBeNull()
    expect(parseSuggestionText('   ')).toBeNull()
    expect(parseSuggestionText(`<text>${'x'.repeat(200)}</text>`)).toBeNull()
    expect(parseSuggestionText('x'.repeat(200))).toBeNull()
  })

  test('a truncated or failed completion is not a suggestion', () => {
    // pi 的压缩 agent 同款闸门：maxTokens 被挤满时拿到的是半句话，不能画出去。
    expect(suggestionFailure('length', false)).toBe(true)
    expect(suggestionFailure('error', false)).toBe(true)
    expect(suggestionFailure('stop', true)).toBe(true)
    expect(suggestionFailure('stop', false)).toBe(false)
    expect(suggestionFailure(undefined, false)).toBe(false)
  })

  test('the draft is data in a tag and the instructions come last', () => {
    const message = suggestionUserText('帮我把这个函数', '[User]: 重构 loader\n[Assistant]: 好了')
    expect(message.startsWith('<conversation>\n[User]: 重构 loader\n[Assistant]: 好了\n</conversation>\n\n# Instructions')).toBe(true)
    expect(message).toContain('<draft>\n帮我把这个函数\n</draft>')
    expect(message).toContain('<text></text>')
    expect(message).not.toContain('Current draft')
  })

  test('an empty draft switches to guessing the next sentence', () => {
    const message = suggestionUserText('', '[User]: 请问仓库是做什么的\n[Assistant]: 我还没读过文件')
    expect(message.startsWith('<conversation>')).toBe(true)
    expect(message).toContain('Predict what the user will type next')
    expect(message).not.toContain('<draft>')
    expect(suggestionUserText('   ', '')).toContain('# Instructions')
  })

  test('serializes the conversation the way pi serializes one for summarization', () => {
    const ctx = {
      sessionManager: {
        getEntries: () => [
          { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '把 loader 改成异步' }] } },
          {
            type: 'message',
            message: {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: '先看实现' },
                { type: 'text', text: '先看一下  现有实现' },
                { type: 'toolCall', name: 'read', arguments: { path: 'src/loader.ts' } },
                { type: 'toolCall', name: 'read', arguments: { path: 'src/index.ts' } },
              ],
            },
          },
          { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: 'export function load() {}' }] } },
          { type: 'message', message: { role: 'toolResult', isError: true, content: [{ type: 'text', text: 'command not found' }] } },
          { type: 'compaction', summary: 'ignored' },
        ],
      },
    }
    expect(suggestionConversation(ctx as never)).toBe([
      '[User]: 把 loader 改成异步',
      '[Assistant thinking]: 先看实现',
      '[Assistant]: 先看一下 现有实现',
      '[Assistant tool calls]: read(path="src/loader.ts"); read(path="src/index.ts")',
      '[Tool result]: export function load() {}',
      '[Tool result error]: command not found',
      '',
      '<read-files>',
      'src/index.ts',
      'src/loader.ts',
      '</read-files>',
    ].join('\n'))
  })

  test('a tool result is truncated rather than carried whole', () => {
    const ctx = {
      sessionManager: {
        getEntries: () => [
          {
            type: 'message',
            message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read', arguments: { path: 'src/loader.ts' } }] },
          },
          { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(2000) }] } },
        ],
      },
    }
    const text = suggestionConversation(ctx as never)
    // pi 的 truncateForSummary：留头 + 标明截了多少字，不是整条塞进去。
    expect(text).toContain('[... 1600 more characters truncated]')
    expect(text).not.toContain('x'.repeat(2000))
    expect(text).toContain('<read-files>\nsrc/loader.ts\n</read-files>')
  })

  test('a long thinking block is truncated the same way', () => {
    const ctx = {
      sessionManager: {
        getEntries: () => [
          { type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'y'.repeat(1000) }, { type: 'text', text: '好的' }] } },
        ],
      },
    }
    const text = suggestionConversation(ctx as never)
    expect(text).toContain('[Assistant thinking]: ' + 'y'.repeat(400) + '\n[... 600 more characters truncated]')
    expect(text).toContain('[Assistant]: 好的')
  })

  test('the file inventory deduplicates, sorts and separates what was changed', () => {
    const ctx = {
      sessionManager: {
        getEntries: () => [
          {
            type: 'message',
            message: {
              role: 'assistant',
              content: [
                { type: 'toolCall', name: 'read', arguments: { path: 'z.ts' } },
                { type: 'toolCall', name: 'read', arguments: { path: 'a.ts' } },
                { type: 'toolCall', name: 'read', arguments: { path: 'a.ts' } },
                { type: 'toolCall', name: 'write', arguments: { path: 'n.ts', content: 'x'.repeat(400) } },
                { type: 'toolCall', name: 'edit', arguments: { path: 'a.ts' } },
                { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } },
                { type: 'toolCall', name: 'read', arguments: { path: 'src/loader.ts' } },
              ],
            },
          },
        ],
      },
    }
    const text = suggestionConversation(ctx as never)
    // 一条消息最多列两个调用，剩下的折成计数。
    expect(text).toContain('[Assistant tool calls]: read(path="z.ts"); read(path="a.ts"); …+5 more')
    // 被改过的文件不再算「只看过」；bash 没有 path，不进清单。
    expect(text).toContain('<read-files>\nsrc/loader.ts\nz.ts\n</read-files>')
    expect(text).toContain('<modified-files>\na.ts\nn.ts\n</modified-files>')
  })

  test('keeps the newest part of a long conversation and drops tool output bulk', () => {
    const long = 'x'.repeat(2000)
    const ctx = {
      sessionManager: {
        getEntries: () => [
          { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'old question' }] } },
          { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: long }] } },
          { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'newest question' }] } },
        ],
      },
    }
    const text = suggestionConversation(ctx as never)
    expect(text).toContain('earlier characters truncated')
    expect(text).toContain('newest question')
    expect(text).not.toContain('old question')
  })
})

describe('generic tool selection', () => {
  test('cannot enable or disable computer-use tools outside the dedicated mode switch', () => {
    expect(applyGuiToolSelection(['read', 'gui_task'], ['bash'])).toEqual(['read'])
    expect(applyGuiToolSelection(['read'], ['bash', 'gui_task'])).toEqual(['read', 'gui_task'])
  })
})

describe('fast search tools', () => {
  type Api = Parameters<typeof enableFastSearchTools>[0]
  const fake = (registered: string[], active: string[]) => {
    let current = [...active]
    return {
      active: () => current,
      pi: {
        getAllTools: () => registered.map((name) => ({ name })),
        getActiveTools: () => current,
        setActiveTools: (names: string[]) => { current = names },
      } as unknown as Api,
    }
  }

  test('打开 pi 默认没激活的 grep', () => {
    const { pi, active } = fake([...FAST_SEARCH_TOOLS, 'read', 'bash', 'edit', 'write'], ['read', 'bash', 'edit', 'write'])
    expect(enableFastSearchTools(pi)).toEqual(['grep'])
    expect(active()).toContain('grep')
    expect(active()).not.toContain('find')
    expect(active()).not.toContain('ls')
  })

  test('已经打开就不动', () => {
    const { pi, active } = fake(['grep', 'read'], ['read', 'bash', 'grep'])
    expect(enableFastSearchTools(pi)).toEqual([])
    expect(active()).toEqual(['read', 'bash', 'grep'])
  })

  test('运行时没注册的工具跳过', () => {
    const { pi } = fake(['grep'], ['read'])
    expect(enableFastSearchTools(pi)).toEqual(['grep'])
  })
})

describe('Expand web search tool', () => {
  test('defaults to an enabled Expand provider without exposing a key', () => {
    expect(resolveWebSearchSettings(null)).toEqual({
      enabled: true,
      baseUrl: 'https://api.expand.ai',
      providerId: 'expand',
      searchUrl: 'https://www.bing.com/search?q=',
    })
  })

  test('builds the three supported modes', () => {
    const settings = resolveWebSearchSettings(null)
    expect(webSearchRequest(settings, 'search', { query: 'pi coding agent' })).toEqual({
      url: 'https://api.expand.ai/v1/fetch?include=',
      body: { url: 'https://www.bing.com/search?q=pi%20coding%20agent' },
    })
    expect(webSearchRequest(settings, 'fetch', { url: 'https://example.com/docs' }).body).toEqual({ url: 'https://example.com/docs' })
    expect(webSearchRequest(settings, 'highlights', { url: 'https://example.com/docs', query: 'authentication', maxResults: 3, minScore: 0.4 }).body).toMatchObject({
      url: 'https://example.com/docs',
      highlights: { query: 'authentication', maxResults: 3, minScore: 0.4 },
    })
  })

  test('keeps web search active by default', () => {
    let active = ['read']
    const pi = {
      getAllTools: () => [{ name: WEB_SEARCH_TOOL }],
      getActiveTools: () => active,
      setActiveTools: (names: string[]) => { active = names },
    }
    expect(enableWebSearchTool(pi)).toBe(true)
    expect(active).toEqual(['read', WEB_SEARCH_TOOL])
    expect(enableWebSearchTool(pi)).toBe(false)
  })

  test('bounds fetched Markdown while retaining the mode label', () => {
    expect(formatWebSearchResult('docs', 'result', 3)).toBe('Expand Web Search：docs\n\nres\n\n[结果过长，已截断]')
  })
})

describe('classifier image input', () => {
  test('accepts data URLs and keeps the declared mime type', () => {
    expect(readClassifierImages(['data:image/png;base64,QUJD'])).toEqual([{type:'image',data:'QUJD',mimeType:'image/png'}])
  })

  test('rejects a file the classifier cannot read before the request is made', () => {
    expect(() => readClassifierImages(['/tmp/notes.txt'])).toThrow('分类器不支持这种图片')
  })
})

describe('今天的日期', () => {
  test('写清楚日期、星期和时区，让「最新」有参照', () => {
    const text = currentDateSection(new Date('2026-12-10T09:30:00+08:00'), 'Asia/Shanghai')
    expect(text).toContain('2026-12-10')
    expect(text).toContain('星期四')
    expect(text).toContain('Asia/Shanghai')
    expect(text).toContain('UTC+08:00')
    // 时间只在说明里出现一次，不参与「今天」的判断
    expect(text).toContain('09:30')
  })

  test('按给定时区算日期，而不是按 UTC：东京的 1 月 1 日不能写成 12 月 31 日', () => {
    const tokyo = currentDateSection(new Date('2026-12-31T16:30:00Z'), 'Asia/Tokyo')
    expect(tokyo).toContain('2027-01-01')
    const utc = currentDateSection(new Date('2026-12-31T16:30:00Z'), 'UTC')
    expect(utc).toContain('2026-12-31')
  })

  test('星期跟着同一时区走', () => {
    // 2026-12-10 是周四；UTC 那边还是 12-09 周三
    expect(currentDateSection(new Date('2026-12-10T02:00:00Z'), 'Asia/Shanghai')).toContain('星期四')
    expect(currentDateSection(new Date('2026-12-10T02:00:00Z'), 'America/New_York')).toContain('星期三')
  })
})

describe('steering 的提示词', () => {
  test('要求先回应插话，再继续工作（否则用户会觉得说了没用）', () => {
    expect(STEERING_GUIDELINE).toContain('先用一两句话直接回应')
    expect(STEERING_GUIDELINE).toContain('再继续工作')
    expect(STEERING_GUIDELINE).toContain('不要等这一轮全部做完')
  })

  test('用户沟通规范逐条对齐 Codex 的 preamble / progress updates', () => {
    // 性格与语气（Codex base_instructions/default.md:15）
    expect(USER_COMMUNICATION_GUIDELINE).toContain('简洁、直接、友好')
    expect(USER_COMMUNICATION_GUIDELINE).toContain('始终让用户清楚知道你正在进行的动作')
    // Preamble messages（default.md:31-48）：调工具前先说，相关动作合并，琐碎读取例外
    expect(USER_COMMUNICATION_GUIDELINE).toContain('### 开场白（Preamble）')
    expect(USER_COMMUNICATION_GUIDELINE).toContain('调用工具之前，先给用户发一段简短的开场白')
    expect(USER_COMMUNICATION_GUIDELINE).toContain('把相关动作归为一组')
    expect(USER_COMMUNICATION_GUIDELINE).toContain('不要为每一次琐碎的读取')
    expect(USER_COMMUNICATION_GUIDELINE).toContain('示例：')
    // Sharing progress updates（default.md:173-179）：长任务按间隔汇报，写大文件前先说
    expect(USER_COMMUNICATION_GUIDELINE).toContain('### 进度更新')
    expect(USER_COMMUNICATION_GUIDELINE).toContain('按合理的间隔向用户反馈进度')
    expect(USER_COMMUNICATION_GUIDELINE).toContain('不要在还没告诉用户你在做什么、为什么之前，就开始编辑或写入大文件')
    expect(USER_COMMUNICATION_GUIDELINE).toContain('把用户带上')
    // 简单动作可跳过格式（最终消息段）
    expect(USER_COMMUNICATION_GUIDELINE).toContain('单个简单动作或确认可以跳过这些格式')
    // 旧版 Orbit 自己的措辞已被 Codex 原文替换
    expect(USER_COMMUNICATION_GUIDELINE).not.toContain('不要逐个播报 Tool Call')
    expect(USER_COMMUNICATION_GUIDELINE).not.toContain('继续当前 Agent Loop')
    expect(USER_COMMUNICATION_GUIDELINE).not.toContain('每一轮开始动手前，先用一句话说明')
  })
})

describe('codemode 标题规则', () => {
  test('挂在 codemode 自己的工具规则上，一轮只加一次', () => {
    const options = { toolGuidelines: { codemode: ['Use codemode to batch independent tool calls'] } as Record<string, string[]> }
    addCodemodeTitleGuideline(options)
    addCodemodeTitleGuideline(options)
    expect(options.toolGuidelines.codemode).toEqual(['Use codemode to batch independent tool calls', CODEMODE_TITLE_GUIDELINE])
    // codemode 还没有任何规则时也能建出这一组。
    const fresh = { toolGuidelines: {} as Record<string, string[]> }
    addCodemodeTitleGuideline(fresh)
    expect(fresh.toolGuidelines.codemode).toEqual([CODEMODE_TITLE_GUIDELINE])
  })

  test('要的是一行注释标题，紧跟 @options 之后', () => {
    expect(CODEMODE_TITLE_GUIDELINE).toContain('一行注释')
    expect(CODEMODE_TITLE_GUIDELINE).toContain('@options')
    expect(CODEMODE_TITLE_GUIDELINE).toContain('用用户的语言')
  })
})
