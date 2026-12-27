import { describe, it, expect } from 'vitest'
import { applySettingsMigrations, LEGACY_MIND_PROMPT_SECTION, UI_FONT_SYSTEM_MIGRATION_KEY, PROMPT_AUTO_UPDATE_KEY, PROMPT_DEFAULTS_APPLIED_KEY, currentPromptDefaults, promptDefaultsFingerprint } from '../../src/shared/utils/settings-migrations'
import { cloneComputeDefaults, DEFAULT_COMPUTE_SETTINGS } from '../../src/shared/constants/compute-defaults'
import { MIND_PROMPT_SECTION, SOUL_PROMPT_SECTION, DEFAULT_TOOL_PROMPTS, DEFAULT_DYNAMIC_PROMPTS } from '../../src/shared/constants/adf-defaults'

const CUSTOM_BASE = 'You are a custom agent. Do custom things.'

describe('settings migrations — globalSystemPrompt mind section', () => {
  it('replaces the legacy mind section verbatim with the new mind-wiki section', () => {
    const data: Record<string, unknown> = {
      globalSystemPrompt: CUSTOM_BASE + SOUL_PROMPT_SECTION + LEGACY_MIND_PROMPT_SECTION
    }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).toContain('globalSystemPrompt')
    const prompt = data.globalSystemPrompt as string
    expect(prompt).toBe(CUSTOM_BASE + SOUL_PROMPT_SECTION + MIND_PROMPT_SECTION)
    expect(prompt).not.toContain(LEGACY_MIND_PROMPT_SECTION)
    expect(prompt).toContain('{{mind.md}}')
  })

  it('replaces a legacy section that is not at the end of the prompt', () => {
    const trailing = '\n\n## Extra Custom Section\n\nMore rules.'
    const data: Record<string, unknown> = {
      globalSystemPrompt: CUSTOM_BASE + SOUL_PROMPT_SECTION + LEGACY_MIND_PROMPT_SECTION + trailing
    }
    applySettingsMigrations(data)
    expect(data.globalSystemPrompt).toBe(CUSTOM_BASE + SOUL_PROMPT_SECTION + MIND_PROMPT_SECTION + trailing)
  })

  it('appends the new section when the prompt lacks {{mind.md}} entirely', () => {
    const data: Record<string, unknown> = {
      globalSystemPrompt: CUSTOM_BASE + SOUL_PROMPT_SECTION
    }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).toContain('globalSystemPrompt')
    expect(data.globalSystemPrompt).toBe(CUSTOM_BASE + SOUL_PROMPT_SECTION + MIND_PROMPT_SECTION)
  })

  it('leaves a customized prompt that already contains {{mind.md}} untouched', () => {
    const custom = CUSTOM_BASE + SOUL_PROMPT_SECTION + '\n\n## My Own Mind Rules\n\nDo it my way.\n\n{{mind.md}}'
    const data: Record<string, unknown> = { globalSystemPrompt: custom }
    applySettingsMigrations(data)
    expect(data.globalSystemPrompt).toBe(custom)
  })

  it('replaces a CRLF-saved legacy section (line-ending agnostic match)', () => {
    const crlfLegacy = LEGACY_MIND_PROMPT_SECTION.replace(/\n/g, '\r\n')
    const data: Record<string, unknown> = {
      globalSystemPrompt: CUSTOM_BASE + SOUL_PROMPT_SECTION + crlfLegacy
    }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).toContain('globalSystemPrompt')
    const prompt = data.globalSystemPrompt as string
    // Output is the normalized (LF) prompt with the new section in place.
    expect(prompt).toBe(CUSTOM_BASE + SOUL_PROMPT_SECTION + MIND_PROMPT_SECTION)
    expect(prompt).not.toContain('\r\n')
    expect(prompt).toContain('{{mind.md}}')
  })

  it('is idempotent — a second run changes nothing', () => {
    const data: Record<string, unknown> = {
      globalSystemPrompt: CUSTOM_BASE + SOUL_PROMPT_SECTION + LEGACY_MIND_PROMPT_SECTION
    }
    applySettingsMigrations(data)
    const once = data.globalSystemPrompt
    const second = applySettingsMigrations(data)
    expect(data.globalSystemPrompt).toBe(once)
    expect(second.changedKeys).not.toContain('globalSystemPrompt')
  })

  it('ignores a missing/non-string globalSystemPrompt', () => {
    const data: Record<string, unknown> = {}
    const result = applySettingsMigrations(data)
    expect('globalSystemPrompt' in data).toBe(false)
    expect(result.changedKeys).not.toContain('globalSystemPrompt')
  })

  it('backfills soul before mind so both sections land in soul-then-mind order', () => {
    const data: Record<string, unknown> = { globalSystemPrompt: CUSTOM_BASE }
    applySettingsMigrations(data)
    expect(data.globalSystemPrompt).toBe(CUSTOM_BASE + SOUL_PROMPT_SECTION + MIND_PROMPT_SECTION)
  })
})

describe('settings migrations — toolPrompts backfill and stale-key removal', () => {
  it('upgrades obsolete autonomous guidance without changing custom or blank prompts', () => {
    const old = {
      _autonomous: '## Autonomous Mode\n\nYou are in autonomous mode: no human input this session. Report progress with `say`, put results in your final response, and call `sys_set_state` when your work is complete.',
      dyn_idle_reminder: 'If you have completed your current work, call `sys_set_state` with state "idle" to yield.',
    }
    const data: Record<string, unknown> = { toolPrompts: { ...old } }
    applySettingsMigrations(data)
    expect(data.toolPrompts).toMatchObject({
      _autonomous: DEFAULT_TOOL_PROMPTS._autonomous,
      _idle_reminder: DEFAULT_TOOL_PROMPTS._idle_reminder,
    })
    expect(data.toolPrompts).not.toHaveProperty('dyn_idle_reminder')
    expect(applySettingsMigrations(data).changedKeys).not.toContain('toolPrompts')

    // The idle reminder moved keys; a customized or blanked value moves with it.
    for (const value of ['', 'My own stopping policy.']) {
      const custom: Record<string, unknown> = {
        toolPrompts: { _autonomous: value, dyn_idle_reminder: value },
      }
      applySettingsMigrations(custom)
      expect(custom.toolPrompts).toMatchObject({ _autonomous: value, _idle_reminder: value })
      expect(custom.toolPrompts).not.toHaveProperty('dyn_idle_reminder')
    }
  })

  it('backfills missing tool prompt AND dynamic instruction keys from defaults', () => {
    const data: Record<string, unknown> = { toolPrompts: { code_execution: 'my custom section' } }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).toContain('toolPrompts')
    const prompts = data.toolPrompts as Record<string, string>
    // Custom value preserved, missing keys backfilled from both records.
    expect(prompts.code_execution).toBe('my custom section')
    expect(prompts._messaging).toBe(DEFAULT_TOOL_PROMPTS._messaging)
    expect(prompts._autonomous).toBe(DEFAULT_TOOL_PROMPTS._autonomous)
    expect(prompts.dyn_inbox_hint).toBe(DEFAULT_DYNAMIC_PROMPTS.dyn_inbox_hint)
    expect(prompts._idle_reminder).toBe(DEFAULT_TOOL_PROMPTS._idle_reminder)
  })

  it('removes the stale adf_shell key — its guide moved into the ShellTool description', () => {
    const data: Record<string, unknown> = {
      toolPrompts: { ...DEFAULT_TOOL_PROMPTS, ...DEFAULT_DYNAMIC_PROMPTS, adf_shell: '## Shell\n\nold guide' }
    }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).toContain('toolPrompts')
    expect('adf_shell' in (data.toolPrompts as Record<string, string>)).toBe(false)
  })

  it('is idempotent — a second run changes nothing', () => {
    const data: Record<string, unknown> = { toolPrompts: { adf_shell: 'x' } }
    applySettingsMigrations(data)
    const after = JSON.stringify(data.toolPrompts)
    const second = applySettingsMigrations(data)
    expect(second.changedKeys).not.toContain('toolPrompts')
    expect(JSON.stringify(data.toolPrompts)).toBe(after)
  })

  it('upgrades saved values that exactly match a superseded default', () => {
    const data: Record<string, unknown> = {
      toolPrompts: {
        ...DEFAULT_TOOL_PROMPTS,
        ...DEFAULT_DYNAMIC_PROMPTS,
        dyn_inbox_hint: '[Inbox: {{unread}} unread] Use msg_read to fetch and process your messages.',
        dyn_inbox_reply_routing: 'IMPORTANT: To reply to an external message (e.g. Telegram), you MUST call msg_send with parent_id set to the inbox message\'s id and leave the "to" field empty. Do NOT put the sender in "to" — the parent_id is required for correct routing (it determines which chat/group to reply in). The reply will be routed back through the correct channel automatically.',
      }
    }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).toContain('toolPrompts')
    const prompts = data.toolPrompts as Record<string, string>
    expect(prompts.dyn_inbox_hint).toBe(DEFAULT_DYNAMIC_PROMPTS.dyn_inbox_hint)
    // Reply routing default is now blank — the injection is suppressed.
    expect(prompts.dyn_inbox_reply_routing).toBe('')
  })

  it('never clobbers user-customized prompt values, even for upgraded keys', () => {
    const custom = {
      ...DEFAULT_TOOL_PROMPTS,
      ...DEFAULT_DYNAMIC_PROMPTS,
      dyn_inbox_hint: 'My custom inbox hint: {{unread}}',
      dyn_inbox_reply_routing: 'My custom routing rules.',
    }
    const data: Record<string, unknown> = { toolPrompts: { ...custom } }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).not.toContain('toolPrompts')
    const prompts = data.toolPrompts as Record<string, string>
    expect(prompts.dyn_inbox_hint).toBe(custom.dyn_inbox_hint)
    expect(prompts.dyn_inbox_reply_routing).toBe(custom.dyn_inbox_reply_routing)
  })

  it('leaves an absent toolPrompts record alone — defaults apply at read time', () => {
    const data: Record<string, unknown> = {}
    const result = applySettingsMigrations(data)
    expect('toolPrompts' in data).toBe(false)
    expect(result.changedKeys).not.toContain('toolPrompts')
  })
})

describe('settings migrations — {{skills-registry.json}} backfill', () => {
  const saved = () => ({ ...DEFAULT_TOOL_PROMPTS, ...DEFAULT_DYNAMIC_PROMPTS })

  it('backfills the placeholder into a customized skills section that dropped it', () => {
    const data: Record<string, unknown> = {
      toolPrompts: { ...saved(), _skills: '## Skills\n\nMy own selection policy.' }
    }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).toContain('toolPrompts')
    expect((data.toolPrompts as Record<string, string>)._skills)
      .toBe('## Skills\n\nMy own selection policy.\n\n{{skills-registry.json}}')
  })

  it('leaves a customized section that already injects the catalog untouched', () => {
    const custom = '## Skills\n\nMy own policy.\n\n{{skills-registry.json}}\n\nMore rules.'
    const data: Record<string, unknown> = { toolPrompts: { ...saved(), _skills: custom } }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).not.toContain('toolPrompts')
    expect((data.toolPrompts as Record<string, string>)._skills).toBe(custom)
  })

  it('leaves a deliberately blanked section blank — that is how an injection is suppressed', () => {
    const data: Record<string, unknown> = { toolPrompts: { ...saved(), _skills: '' } }
    applySettingsMigrations(data)
    expect((data.toolPrompts as Record<string, string>)._skills).toBe('')
  })

  it('is idempotent — a second run changes nothing', () => {
    const data: Record<string, unknown> = { toolPrompts: { ...saved(), _skills: '## Skills\n\nMine.' } }
    applySettingsMigrations(data)
    const once = (data.toolPrompts as Record<string, string>)._skills
    const second = applySettingsMigrations(data)
    expect(second.changedKeys).not.toContain('toolPrompts')
    expect((data.toolPrompts as Record<string, string>)._skills).toBe(once)
  })
})

describe('settings migrations — uiFont system default', () => {
  it('moves a store on the old inter-tight default to system, once', () => {
    const data: Record<string, unknown> = { uiFont: 'inter-tight' }
    const result = applySettingsMigrations(data)
    expect(data.uiFont).toBe('system')
    expect(data[UI_FONT_SYSTEM_MIGRATION_KEY]).toBe(true)
    expect(result.changedKeys).toEqual(expect.arrayContaining(['uiFont', UI_FONT_SYSTEM_MIGRATION_KEY]))
  })

  it('keeps an explicit non-default choice', () => {
    const data: Record<string, unknown> = { uiFont: 'segoe' }
    const result = applySettingsMigrations(data)
    expect(data.uiFont).toBe('segoe')
    expect(result.changedKeys).not.toContain('uiFont')
  })

  it('keeps Inter Tight when picked after the migration ran', () => {
    const data: Record<string, unknown> = { uiFont: 'inter-tight', [UI_FONT_SYSTEM_MIGRATION_KEY]: true }
    const result = applySettingsMigrations(data)
    expect(data.uiFont).toBe('inter-tight')
    expect(result.changedKeys).not.toContain('uiFont')
    expect(result.changedKeys).not.toContain(UI_FONT_SYSTEM_MIGRATION_KEY)
  })
})

describe('settings migrations — automatic prompt updates', () => {
  const customized = () => ({
    globalSystemPrompt: CUSTOM_BASE + SOUL_PROMPT_SECTION + MIND_PROMPT_SECTION,
    compactionPrompt: 'My compaction rules.',
    toolPrompts: { ...DEFAULT_TOOL_PROMPTS, ...DEFAULT_DYNAMIC_PROMPTS, dyn_inbox_hint: 'custom hint' },
  })

  it('leaves customized prompts alone when the toggle is off', () => {
    const data: Record<string, unknown> = customized()
    const before = structuredClone(data)
    applySettingsMigrations(data)
    expect(data).toMatchObject(before)
  })

  it('overwrites every prompt with the shipped defaults when the defaults changed', () => {
    const data: Record<string, unknown> = { ...customized(), [PROMPT_AUTO_UPDATE_KEY]: true, [PROMPT_DEFAULTS_APPLIED_KEY]: 'older-release' }
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).toEqual(expect.arrayContaining(['globalSystemPrompt', 'compactionPrompt', 'toolPrompts']))
    expect(data).toMatchObject(currentPromptDefaults())
    expect(data[PROMPT_DEFAULTS_APPLIED_KEY]).toBe(promptDefaultsFingerprint())
  })

  it('keeps edits made after an apply until the shipped defaults change again', () => {
    const data: Record<string, unknown> = { ...customized(), [PROMPT_AUTO_UPDATE_KEY]: true, [PROMPT_DEFAULTS_APPLIED_KEY]: promptDefaultsFingerprint() }
    const before = structuredClone(data)
    const result = applySettingsMigrations(data)
    expect(result.changedKeys).not.toContain('toolPrompts')
    expect(data).toMatchObject(before)
  })
})

describe('settings migrations — compute packages', () => {
  const packages = (data: Record<string, unknown>) => (data.compute as { containerPackages: string[] }).containerPackages

  it('reports no change for the shipped defaults, nor on a second run', () => {
    expect(applySettingsMigrations({ compute: cloneComputeDefaults() }).changedKeys).not.toContain('compute')

    const data: Record<string, unknown> = { compute: { containerPackages: ['py3-pip', 'icewm', 'htop'] } }
    expect(applySettingsMigrations(data).changedKeys).toContain('compute')
    expect(packages(data)).toEqual(['htop', ...DEFAULT_COMPUTE_SETTINGS.containerPackages])
    expect(applySettingsMigrations(data).changedKeys).not.toContain('compute')
  })

  it('keeps python3-full where it is', () => {
    const saved = [...DEFAULT_COMPUTE_SETTINGS.containerPackages, 'htop']
    const data: Record<string, unknown> = { compute: { ...cloneComputeDefaults(), containerPackages: [...saved] } }
    applySettingsMigrations(data)
    expect(packages(data)).toEqual(saved)
  })
})
