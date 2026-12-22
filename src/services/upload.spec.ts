import { describe, expect, it } from 'vitest'

import { sampleTree } from '@/test/fixtures'

import {
  isGenericName,
  markdownFor,
  sanitizeFileName,
  shrinkImage,
  stagedName,
  uniqueName,
} from './upload'

describe('upload helpers', () => {
  it('makes file names safe', () => {
    expect(sanitizeFileName('a/b\\c:d?.jpg')).toBe('a-b-c-d-.jpg')
    expect(sanitizeFileName('  Foto   vom  Strand.jpg ')).toBe('Foto vom Strand.jpg')
    expect(sanitizeFileName('.versteckt')).toBe('versteckt')
    expect(sanitizeFileName('...')).toBe('file')
  })

  it('finds a free name in the folder', () => {
    const root = sampleTree()
    expect(uniqueName(root, 'neu.png')).toBe('neu.png')
    expect(uniqueName(root, 'Logo.PNG')).toBe('Logo (2).PNG')
    root.resources.push({ ...root.resources[0]!, id: 'r2', name: 'logo (2).png' })
    expect(uniqueName(root, 'logo.png')).toBe('logo (3).png')
    expect(
      uniqueName({ ...root, resources: [{ ...root.resources[0]!, name: 'README' }] }, 'README'),
    ).toBe('README (2)')
  })

  it('writes markdown for images and other files', () => {
    expect(markdownFor('Foto (2).jpg', true)).toBe('![Foto (2)](Foto%20%282%29.jpg)')
    expect(markdownFor('Einkaufsliste.pdf', false)).toBe('[Einkaufsliste.pdf](Einkaufsliste.pdf)')
    expect(markdownFor('Grüße [alt].png', true)).toBe('![Grüße alt](Grüße%20%5Balt%5D.png)')
    expect(markdownFor('logo.png', true, '../img/logo.png')).toBe('![logo](../img/logo.png)')
  })

  it('keeps files it does not shrink', async () => {
    const png = new File(['x'], 'a.png', { type: 'image/png' })
    expect(await shrinkImage(png)).toBe(png)
  })

  it('tells names that say nothing about the file', () => {
    const generic = [
      'image.png',
      'Image (2).png',
      'IMG_1234.jpg',
      'IMG-20261221-WA0001.jpg',
      'DSC01234.JPG',
      'PXL_20261221_101010.jpg',
      'P1234567.jpg',
      'Screenshot 2026-12-21 at 10.00.00.png',
      'Bildschirmfoto vom 2026-12-21 10-00-00.png',
      'Screenshot from 2026-12-21 10-00-00.png',
      'WhatsApp Image 2026-12-21 at 10.00.jpeg',
      'Screenshot_from-2026.png',
      'Foto von (3).jpg',
      'Foto.jpg',
      'download.pdf',
      '20261221_101010.jpg',
      'image-3fa2.png',
    ]
    expect(generic.filter((name) => !isGenericName(name))).toEqual([])
    const telling = [
      'Photo-Album.jpg',
      'file-list.pdf',
      'Download-Anleitung.pdf',
      'Fotobuch.pdf',
      'Imagefilm.mp4',
      'Gartenplan.png',
      'Pizza 2.jpg',
      'Foto von Oma 2.jpg',
      'Bilderrahmen 3.stl',
    ]
    expect(telling.filter((name) => isGenericName(name))).toEqual([])
  })

  it('tags generic and offline names with the reservation id', () => {
    const root = sampleTree()
    const id = '3fa2c0de-0000-4000-8000-000000000000'
    expect(stagedName(root, 'Gartenplan.png', id, false)).toBe('Gartenplan.png')
    expect(stagedName(root, 'image.png', id, false)).toBe('image-3fa2.png')
    expect(stagedName(root, 'Gartenplan.png', id, true)).toBe('Gartenplan-3fa2.png')
    expect(stagedName(root, 'README', id, true)).toBe('README-3fa2')
  })
})
