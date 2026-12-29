import { describe, expect, it } from 'vitest'
import { HttpError, diffFiles, resolveInFiles, safeUploadName } from '../server/store'
import { renderProblem } from '../server/preview'
import { desktopEditorHere, isFileRequest } from '../server/config'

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
  it('trims spaces and keeps the file type of a very long name', () => {
    expect(safeUploadName('  notes.txt ')).toBe('notes.txt')
    const long = safeUploadName(`${'n'.repeat(300)}.docx`)
    expect(long).toHaveLength(120)
    expect(long.endsWith('.docx')).toBe(true)
    expect(safeUploadName('x'.repeat(300))).toHaveLength(120)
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

describe('renderProblem', () => {
  it("shows the renderer's sentence, not its JSON envelope", () => {
    expect(renderProblem('{"status":"error","code":3,"message":"the input document did not open"}')).toBe(
      'the input document did not open',
    )
    expect(renderProblem('plain failure text')).toBe('plain failure text')
    expect(renderProblem('{"status":"error"}')).toBe('{"status":"error"}')
    expect(renderProblem('')).toBe('the renderer gave no reason')
  })
})

describe('desktopEditorHere', () => {
  it('offers the desktop editor only on the person’s own computer', () => {
    expect(desktopEditorHere('127.0.0.1', undefined)).toBe(true)
    expect(desktopEditorHere('localhost', undefined)).toBe(true)
    expect(desktopEditorHere('::1', undefined)).toBe(true)
  })
  it('does not offer it on a server', () => {
    // behind a reverse proxy the server still listens on 127.0.0.1: the public address is what marks it as a server
    expect(desktopEditorHere('127.0.0.1', 'https://heyoffice.example.com')).toBe(false)
    expect(desktopEditorHere('0.0.0.0', undefined)).toBe(false)
    expect(desktopEditorHere('192.168.1.20', undefined)).toBe(false)
    expect(desktopEditorHere('0.0.0.0', 'https://heyoffice.example.com')).toBe(false)
  })
})

describe('isFileRequest', () => {
  it('treats scripts, styles and pictures as files', () => {
    expect(isFileRequest('assets/index-X4cHv-b7.js')).toBe(true)
    expect(isFileRequest('assets/index-CzfNonc1.css')).toBe(true)
    expect(isFileRequest('assets/anything')).toBe(true)
    expect(isFileRequest('studio/ocean.mp4')).toBe(true)
    expect(isFileRequest('favicon.ico')).toBe(true)
    expect(isFileRequest('assets\\index-old.js')).toBe(true)
  })
  it('treats page addresses as pages', () => {
    expect(isFileRequest('')).toBe(false)
    expect(isFileRequest('studio')).toBe(false)
    expect(isFileRequest('c/0b1f6c2e-7d1a-4f0e-9f57-3a1c2d4e5f60')).toBe(false)
    expect(isFileRequest('index.html')).toBe(false)
    expect(isFileRequest('v1.2/notes')).toBe(false)
    expect(isFileRequest('some.folder/page')).toBe(false)
  })
})
