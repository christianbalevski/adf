/**
 * The Reasoning picker (ReasoningLevelSelect.tsx): the selected model's own
 * levels, never a remapped stored level, free text when the levels are
 * unknown. Static markup and element-tree checks; no jsdom.
 */
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ReasoningLevelSelect, takesReasoningBudget } from '../../../src/renderer/components/agent/ReasoningLevelSelect'

// Vitest compiles JSX with the classic runtime (the renderer build uses the automatic one).
;(globalThis as { React?: typeof React }).React = React

const options = (html: string) => [...html.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map(([, value, label]) => ({ value, label }))
const selectedValue = (html: string) => /<option value="([^"]*)" selected=""/.exec(html)?.[1]

// The <select> element the component returns, to call its onChange without a DOM.
const selectOf = (el: React.ReactElement) => el as React.ReactElement<{ onChange: (e: { target: { value: string } }) => void }>

describe('ReasoningLevelSelect', () => {
  it('lists the model\'s levels in its own words, Off first, the default marked', () => {
    const html = renderToStaticMarkup(
      <ReasoningLevelSelect levels={{ levels: ['low', 'medium', 'high', 'persistent'], default: 'medium' }} value="high" enabled onChange={() => {}} />,
    )
    expect(options(html)).toEqual([
      { value: '', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium (default)' },
      { value: 'high', label: 'High' },
      { value: 'persistent', label: 'Persistent' },
    ])
    expect(selectedValue(html)).toBe('high')
  })

  it('a stored level the model does not list stays selected and is marked', () => {
    const html = renderToStaticMarkup(<ReasoningLevelSelect levels={{ levels: ['low', 'high'] }} value="max" enabled onChange={() => {}} />)
    expect(options(html).at(-1)).toEqual({ value: 'max', label: 'max (not listed for this model)' })
    expect(selectedValue(html)).toBe('max')
  })

  it('Off when no reasoning is stored; "On (no level)" for reasoning without a level', () => {
    const off = renderToStaticMarkup(<ReasoningLevelSelect levels={{ levels: ['low'] }} enabled={false} onChange={() => {}} />)
    expect(selectedValue(off)).toBe('')
    expect(options(off).map((o) => o.label)).toEqual(['Off', 'Low'])
    const on = renderToStaticMarkup(<ReasoningLevelSelect levels={{ levels: ['low'] }} enabled onChange={() => {}} />)
    expect(options(on).map((o) => o.label)).toEqual(['Off', 'On (no level)', 'Low'])
    expect(selectedValue(on)).toBe('__on__')
  })

  it('a budget-only model (no levels) offers Off and On', () => {
    const html = renderToStaticMarkup(<ReasoningLevelSelect levels={{ levels: [], budget: true }} enabled={false} onChange={() => {}} />)
    expect(options(html).map((o) => o.label)).toEqual(['Off', 'On (no level)'])
  })

  it('choosing: Off is null, On (no level) is \'\', a level is itself', () => {
    const onChange = vi.fn()
    const el = selectOf(ReasoningLevelSelect({ levels: { levels: ['low', 'max'] }, value: 'low', enabled: true, onChange }) as React.ReactElement)
    el.props.onChange({ target: { value: '' } })
    el.props.onChange({ target: { value: '__on__' } })
    el.props.onChange({ target: { value: 'max' } })
    expect(onChange.mock.calls).toEqual([[null], [''], ['max']])
  })

  it('unknown levels: a text input with common names to pick from, holding the stored level', () => {
    const html = renderToStaticMarkup(<ReasoningLevelSelect value="persistent" enabled onChange={() => {}} />)
    expect(html).toContain('<input type="text" list="adf-reasoning-levels"')
    expect(html).toContain('value="persistent"')
    for (const level of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) expect(html).toContain(`<option value="${level}">`)
    expect(html).not.toContain('<select')
  })

  it('the budget input shows for a budget model or unknown levels only', () => {
    expect(takesReasoningBudget(undefined)).toBe(true)
    expect(takesReasoningBudget({ levels: ['low'], budget: true })).toBe(true)
    // Level-only providers take no budget, even when the model's levels are unknown.
    expect(takesReasoningBudget(undefined, 'openai')).toBe(false)
    expect(takesReasoningBudget(undefined, 'anthropic')).toBe(true)
    expect(takesReasoningBudget({ levels: ['low', 'max'] })).toBe(false)
  })
})
