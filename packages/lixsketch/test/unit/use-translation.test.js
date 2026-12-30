import { describe, expect, it } from 'vitest'
import { useTranslation } from '../../src/react/hooks/useTranslation.js'

describe('useTranslation', () => {
  it('returns en locale and a no-op setLocale', () => {
    const { locale, setLocale } = useTranslation()
    expect(locale).toBe('en')
    expect(typeof setLocale).toBe('function')
    expect(() => setLocale('de')).not.toThrow()
    expect(setLocale('de')).toBeUndefined()
    expect(useTranslation().locale).toBe('en')
  })

  it('returns override labels for known keys', () => {
    const { t } = useTranslation()
    expect(t('sidebar.bringForward')).toBe('Bring forward')
    expect(t('sidebar.sectionHeader.stroke')).toBe('Stroke')
    expect(t('menu.saveShare')).toBe('Save & share')
  })

  it('auto-formats keys not in OVERRIDES, including camelCase and hyphenated segments', () => {
    const { t } = useTranslation()
    expect(t('links.reportIssue')).toBe('Report Issue')
    expect(t('tools.free-draw')).toBe('Free draw')
    expect(t('singleWord')).toBe('Single Word')
    expect(t('plain')).toBe('Plain')
  })

  it('prefers string fallback over OVERRIDES and auto-formatting', () => {
    const { t } = useTranslation()
    expect(t('sidebar.bringForward', 'Custom forward')).toBe('Custom forward')
    expect(t('unknown.key', 'Fallback')).toBe('Fallback')
  })

  it('supports options object with defaultValue and falls through when empty', () => {
    const { t } = useTranslation()
    expect(t('sidebar.bringForward', { defaultValue: 'Override via opts' })).toBe('Override via opts')
    expect(t('unknown.key', { defaultValue: 'From options' })).toBe('From options')
    expect(t('sidebar.bringForward', { defaultValue: '' })).toBe('Bring forward')
    expect(t('tools.free-draw', { defaultValue: '' })).toBe('Free draw')
    expect(t('tools.free-draw', {})).toBe('Free draw')
  })

  it('always returns a string for non-string keys, with or without fallback', () => {
    const { t } = useTranslation()
    expect(t(undefined)).toBe('')
    expect(t(null)).toBe('')
    expect(t(123)).toBe('')
    expect(t(undefined, 'Close')).toBe('Close')
    expect(t(null, { defaultValue: 'Close' })).toBe('Close')
    expect(t(undefined, { defaultValue: '' })).toBe('')
    expect(t(undefined, {})).toBe('')
    expect(t(123, { defaultValue: 456 })).toBe('')
  })
})
