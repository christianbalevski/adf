/**
 * Spec 5.19: `context.audit` has priority over the top-level `audit`, and the
 * two are not merged. A tool that is given `audit` writes the one in effect.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AdfWorkspace } from '../../../src/main/adf/adf-workspace'
import { AgentNetworks } from '../../../src/main/services/agent-network'
import { CreateAdfTool } from '../../../src/main/tools/built-in/sys-create-adf.tool'
import { SysUpdateConfigTool } from '../../../src/main/tools/built-in/sys-update-config.tool'
import { effectiveAudit } from '../../../src/shared/utils/effective-audit'
import type { AgentConfig } from '../../../src/shared/types/adf-v02.types'

const DEFAULTS = { loop: true, inbox: false, outbox: false, files: false }
const FILES_ONLY = { loop: false, inbox: false, outbox: false, files: true }

let dir: string
let ws: AdfWorkspace

function change(edit: (config: AgentConfig) => void): void {
  const config = ws.getAgentConfig()
  edit(config)
  ws.setAgentConfig(config)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adf-audit-setting-'))
  ws = AdfWorkspace.create(join(dir, 'parent.adf'), { name: 'parent' })
})
afterEach(() => {
  ws.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('sys_update_config on audit', () => {
  const update = (input: Record<string, unknown>) => new SysUpdateConfigTool(new AgentNetworks()).execute(input, ws)

  it('writes one key to context.audit, and the setting has effect', async () => {
    const result = await update({ path: 'audit.files', value: true })
    expect(result).toMatchObject({ isError: false, content: expect.stringContaining('Updated context.audit.files.') })
    expect(ws.getAgentConfig().context.audit).toEqual({ ...DEFAULTS, files: true })
    expect(ws.getAgentConfig().audit).toEqual(DEFAULTS)
    ws.writeFile('a.txt', 'x')
    ws.deleteFile('a.txt')
    expect(ws.listAudits().map(a => a.source)).toEqual(['file'])
  })

  it('writes the whole object to context.audit', async () => {
    await update({ path: 'audit', value: FILES_ONLY })
    expect(ws.getAgentConfig().context.audit).toEqual(FILES_ONLY)
  })

  it('writes the top-level audit of an agent without context.audit', async () => {
    change(c => { delete c.context.audit })
    const result = await update({ path: 'audit.files', value: true })
    expect(result.content).toBe('Updated audit.files.')
    expect(ws.getAgentConfig().audit).toEqual({ ...DEFAULTS, files: true })
    expect(ws.getAgentConfig().context.audit).toBeUndefined()
  })

  it.each(['audit', 'audit.loop', 'context', 'context.audit', 'context.audit.loop'])('a lock on %s denies it, and the owner can approve it once', async (lock) => {
    change(c => { c.locked_fields = [lock] })
    for (const input of [{ path: 'audit.loop', value: false }, { path: 'audit', value: FILES_ONLY }]) {
      const denied = await update({ ...input })
      expect(denied.protection).toMatchObject({ kind: 'config_lock', level: 'locked_fields' })
      expect(denied.protection!.description).toContain('"context.audit')
      expect(ws.getAgentConfig().context.audit).toEqual(DEFAULTS)
    }
    const approved = await update({ path: 'audit.loop', value: false, _protection_override: true })
    expect(approved.content).toContain('protection override')
    expect(ws.getAgentConfig().context.audit!.loop).toBe(false)
  })

  it.each(['audit', 'audit.loop'])('a lock on %s also denies writes to context.audit', async (lock) => {
    change(c => { c.locked_fields = [lock] })
    const { context } = ws.getAgentConfig()
    const off = { ...DEFAULTS, loop: false }
    const writes = [
      { path: 'context.audit.loop', value: false },
      { path: 'context.audit', value: off },
      { path: 'context', value: { ...context, audit: off } },
    ]
    for (const input of writes) {
      expect((await update({ ...input })).protection).toMatchObject({ kind: 'config_lock', level: 'locked_fields' })
      expect(ws.getAgentConfig().context.audit).toEqual(DEFAULTS)
    }
    // The other fields of context stay writable, one by one and as a whole.
    expect((await update({ path: 'context.compact_threshold', value: 5000 })).isError).toBe(false)
    expect((await update({ path: 'context', value: { ...context, compact_threshold: 6000 } })).isError).toBe(false)
    expect(ws.getAgentConfig().context).toMatchObject({ compact_threshold: 6000, audit: DEFAULTS })
    const approved = await update({ path: 'context.audit.loop', value: false, _protection_override: true })
    expect(approved.content).toContain('protection override')
    expect(ws.getAgentConfig().context.audit!.loop).toBe(false)
  })

  it('a lock on audit.loop leaves the other keys of context.audit writable', async () => {
    change(c => { c.locked_fields = ['audit.loop'] })
    expect((await update({ path: 'context.audit.files', value: true })).isError).toBe(false)
  })

  it('a locked audit cannot be replaced by a new context.audit', async () => {
    change(c => { delete c.context.audit; c.locked_fields = ['audit'] })
    const denied = await update({ path: 'context.audit', value: FILES_ONLY })
    expect(denied.protection).toMatchObject({ kind: 'config_lock' })
    expect(ws.getAgentConfig().context.audit).toBeUndefined()
  })

  describe('keys that the write leaves out keep the setting in effect', () => {
    const ON = { loop: true, inbox: true, outbox: true, files: false }

    it.each(['audit.loop', 'context.audit.loop', 'audit.inbox', 'context.audit.outbox'])('one key of a new context.audit, with a lock on %s', async (lock) => {
      change(c => { delete c.context.audit; c.audit = ON; c.locked_fields = [lock] })
      const result = await update({ path: 'context.audit.files', value: true })
      expect(result.content).toBe('Updated context.audit.files.')
      expect(ws.getAgentConfig().context.audit).toEqual({ ...ON, files: true })
      const key = lock.split('.').at(-1)!
      expect((await update({ path: `context.audit.${key}`, value: false })).protection).toMatchObject({ kind: 'config_lock' })
      expect(ws.getAgentConfig().context.audit).toEqual({ ...ON, files: true })
    })

    it.each([false, true])('one key or a partial object, only the top-level audit: %s', async (topLevelOnly) => {
      const reset = () => change(c => { c.audit = ON; if (topLevelOnly) delete c.context.audit; else c.context.audit = ON })
      const inEffect = () => effectiveAudit(ws.getAgentConfig())
      const { context: noAudit } = ws.getAgentConfig()
      delete noAudit.audit
      const cases: Array<[string, unknown, unknown]> = [
        ['context.audit.files', true, { ...ON, files: true }],
        ['audit.files', true, { ...ON, files: true }],
        ['audit', { files: true }, { ...ON, files: true }],
        ['audit', {}, ON],
        ['audit', { loop: false }, { ...ON, loop: false }],
        ['context.audit', { files: true }, { ...ON, files: true }],
        ['context', { ...noAudit, audit: { files: true } }, { ...ON, files: true }],
        ['context', noAudit, ON],
      ]
      for (const [path, value, expected] of cases) {
        reset()
        expect((await update({ path, value: structuredClone(value) })).isError).toBe(false)
        expect({ path, audit: inEffect() }).toEqual({ path, audit: expected })
      }
    })

    it.each(['audit.loop', 'audit'])('a context value and a lock on %s', async (lock) => {
      change(c => { c.locked_fields = [lock] })
      const { context } = ws.getAgentConfig()
      const files = await update({ path: 'context', value: { ...context, audit: { files: true } } })
      expect(files.isError).toBe(lock === 'audit')
      const loop = await update({ path: 'context', value: { ...context, audit: { loop: false } } })
      expect(loop.protection).toMatchObject({ kind: 'config_lock', target: lock })
      expect(loop.content).toContain(`'${lock}' is locked.`)
      expect(ws.getAgentConfig().context.audit!.loop).toBe(true)
    })
  })

  it('refuses lock, restriction and prototype keys below audit', async () => {
    for (const key of ['locked', 'restricted', '__proto__']) {
      const result = await update({ path: `audit.${key}`, value: true, _protection_override: true })
      expect(result.isError).toBe(true)
      expect(result.protection).toBeUndefined()
    }
  })
})

describe('sys_create_adf with audit', () => {
  const create = async (input: Record<string, unknown>) => {
    const result = await new CreateAdfTool(new AgentNetworks()).execute({ name: 'child', ...input }, ws)
    if (result.isError) return { result }
    const child = AdfWorkspace.open(join(dir, 'child.adf'))
    try { return { result, config: child.getAgentConfig() } } finally { child.close() }
  }
  /** Stores an agent file with this config as template.adf in the parent. */
  const template = (edit: (config: AgentConfig) => void) => {
    const path = join(dir, 'template.adf')
    const tpl = AdfWorkspace.create(path, { name: 'template' })
    const config = tpl.getAgentConfig()
    edit(config)
    tpl.setAgentConfig(config)
    tpl.close()
    ws.getDatabase().writeFile('template.adf', readFileSync(path), undefined, 'none')
    return 'template.adf'
  }

  it('sets context.audit of the child', async () => {
    const { result, config } = await create({ audit: FILES_ONLY })
    expect(config!.context.audit).toEqual(FILES_ONLY)
    expect(result.content).toContain('context.audit')
  })

  it('lets context.audit decide when both are given', async () => {
    const { config } = await create({ audit: FILES_ONLY, context: { audit: { ...DEFAULTS, inbox: true } } })
    expect(config!.context.audit).toEqual({ ...DEFAULTS, inbox: true })
  })

  it.each(['audit', 'context.audit'])('a partial %s keeps the other keys of the template, or the defaults', async (path) => {
    const partial = (audit: object) => path === 'audit' ? { audit } : { context: { audit } }
    expect((await create(partial({ files: true }))).config!.context.audit).toEqual({ ...DEFAULTS, files: true })
    rmSync(join(dir, 'child.adf'))
    const locked = template(c => { c.context.audit = { ...FILES_ONLY, inbox: true }; c.locked_fields = ['audit.inbox'] })
    expect((await create({ ...partial({ outbox: true }), template: locked })).config!.context.audit).toEqual({ loop: false, inbox: true, outbox: true, files: true })
    rmSync(join(dir, 'child.adf'))
    expect((await create({ ...partial({ files: false }), template: locked })).config!.context.audit).toEqual({ ...FILES_ONLY, inbox: true, files: false })
  })

  it('overrides the context.audit of a template', async () => {
    const { config } = await create({ audit: FILES_ONLY, template: template(c => { c.context.audit = { ...DEFAULTS, inbox: true } }) })
    expect(config!.context.audit).toEqual(FILES_ONLY)
  })

  it('keeps the setting of a template that has only the top-level audit', async () => {
    const { config } = await create({ template: template(c => { delete c.context.audit; c.audit = FILES_ONLY }) })
    expect(config!.context.audit).toEqual(FILES_ONLY)
  })

  it.each(['audit', 'audit.loop', 'context', 'context.audit', 'context.audit.loop'])('a template lock on %s denies it', async (lock) => {
    const locked = template(c => { c.locked_fields = [lock] })
    for (const input of [{ audit: FILES_ONLY }, { context: { audit: FILES_ONLY } }]) {
      const { result } = await create({ ...input, template: locked })
      expect(result).toMatchObject({ isError: true, content: expect.stringContaining(`Template locks '${lock}'`) })
    }
  })

  it('a template lock on audit compares with the setting in effect in the template', async () => {
    const locked = template(c => { c.locked_fields = ['audit']; c.context.audit = FILES_ONLY })
    expect((await create({ audit: DEFAULTS, template: locked })).result.isError).toBe(true)
    const { config } = await create({ audit: FILES_ONLY, context: { compact_threshold: 5000 }, template: locked })
    expect(config!.context).toMatchObject({ compact_threshold: 5000, audit: FILES_ONLY })
  })
})

describe('adf_parent_did of a child', () => {
  const parentOf = async () => {
    await new CreateAdfTool(new AgentNetworks()).execute({ name: 'child' }, ws)
    const child = AdfWorkspace.open(join(dir, 'child.adf'))
    try { return child.getMeta('adf_parent_did') } finally { child.close() }
  }

  it('stays empty when the parent has no DID', async () => {
    expect(ws.getDid()).toBeNull()
    expect(await parentOf()).toBe('')
  })

  it('is the DID of the parent', async () => {
    ws.setMeta('adf_did', 'did:key:zParent', 'readonly')
    expect(await parentOf()).toBe('did:key:zParent')
  })
})
