import { describe, expect, it } from 'vitest'
import { HttpError, diffFiles, resolveInFiles, safeUploadName } from '../server/store'

const ID = '11111111-2222-3333-4444-555555555555'

describe('resolveInFiles', () => {
  it('accepts a path inside the workspace', () => {
    expect(resolveInFiles(ID, 'deck/report.docx')).toMatch(/files\/deck\/report\.docx$/)
  })
  it.each(['../conversation.json', '../../x', '/etc/passwd', 'a/../../b'])('rejects %s', (p) => {
    expect(() => resolveInFiles(ID, p)).toThrow(HttpError)
  })
  it('rejects hidden paths', () => {
    expect(() => resolveInFiles(ID, '.previews/x/page.png')).toThrow(HttpError)
  })
  it('rejects a bad conversation id', () => {
    expect(() => resolveInFiles('../../etc', 'a.docx')).toThrow(HttpError)
  })
})

describe('safeUploadName', () => {
  it('keeps only the file name', () => {
    expect(safeUploadName('../../etc/passwd')).toBe('passwd')
    expect(safeUploadName('C:\\Users\\a\\report.docx')).toBe('report.docx')
  })
  it('never yields a hidden or empty name', () => {
    expect(safeUploadName('.env')).toBe('env')
    expect(safeUploadName('...')).toBe('upload')
    expect(safeUploadName('')).toBe('upload')
  })
})

describe('diffFiles', () => {
  it('reports created and updated files only', () => {
    const before = new Map([
      ['a.docx', { size: 1, mtime: 1 }],
      ['b.xlsx', { size: 2, mtime: 2 }],
    ])
    const after = new Map([
      ['a.docx', { size: 1, mtime: 1 }],
      ['b.xlsx', { size: 3, mtime: 5 }],
      ['c.pptx', { size: 9, mtime: 9 }],
    ])
    expect(diffFiles(before, after)).toEqual([
      { path: 'b.xlsx', size: 3, mtime: 5, change: 'updated' },
      { path: 'c.pptx', size: 9, mtime: 9, change: 'created' },
    ])
  })
})
