import { describe, expect, it } from 'vitest'

import type { PendingResource } from '@/api'

import { pendingLabel, placeholderUrl, rejectionText, uploaderName } from './pendingUploads'

const anna = { accountId: 'a-1', displayName: 'Anna', color: '#e91e63' }

describe('pending uploads', () => {
  it('says where a file of this browser stands', () => {
    const pending = (state: PendingResource['state']): PendingResource => ({
      reservationId: 'r-1',
      state,
    })
    expect(pendingLabel(pending('staged'), 100)).toBe('Not on the server yet')
    expect(pendingLabel(pending('registered'), 100)).toBe('Waiting to upload')
    expect(pendingLabel(pending('uploading'), 100, 40)).toBe('Uploading 40 %')
    expect(pendingLabel({ ...pending('rejected'), reason: 'too-large' }, 100)).toBe(
      'Failed: file too large',
    )
  })

  it('says that a new version of a file is under way', () => {
    const pending: PendingResource = { reservationId: 'r-1', state: 'uploading', replaces: 'f-1' }
    expect(pendingLabel(pending, 100, 40)).toBe('New version uploading 40 %')
    expect(pendingLabel({ ...pending, state: 'staged' }, 100)).toBe(
      'New version not on the server yet',
    )
  })

  it('says who uploads a file of another browser, and how far', () => {
    const waiting: PendingResource = {
      reservationId: 'r-1',
      state: 'registered',
      uploader: { ...anna, device: 'Pixel 8' },
    }
    expect(pendingLabel(waiting, 100)).toBe('Waiting for upload from Anna (Pixel 8)')
    expect(pendingLabel({ ...waiting, state: 'uploading', received: 25 }, 100)).toBe(
      'Waiting for upload from Anna (Pixel 8), 25 %',
    )
    // the own account on another device
    expect(pendingLabel(waiting, 100, undefined, 'a-1')).toBe(
      'Waiting for upload from you (Pixel 8)',
    )
    expect(
      pendingLabel({ ...waiting, state: 'rejected', reason: 'quota', uploader: anna }, 100),
    ).toBe('Upload from Anna failed: too many files waiting to upload')
    expect(uploaderName({ reservationId: 'r-1', state: 'staged' })).toBe('you')
  })

  it('words the reasons of a refusal', () => {
    expect(rejectionText('invalid', 'mimeType')).toBe('the server refused its mimeType')
    expect(rejectionText('page-rejected')).toBe('the page it belongs to was refused')
    expect(rejectionText('lost')).toBe('the file is not in this browser any more')
    expect(rejectionText('something-new', 'Neu')).toBe('Neu')
    expect(rejectionText(undefined)).toBe('refused by the server')
  })

  it('draws a box with the name and the text, escaped', () => {
    const url = placeholderUrl('<Garten & Haus>', 'Waiting for upload from Anna')
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    const svg = decodeURIComponent(url.slice(url.indexOf(',') + 1))
    expect(svg).toContain('&#60;Garten &#38; Haus&#62;')
    expect(svg).toContain('Waiting for upload from Anna')
    expect(svg).not.toContain('<Garten')
  })

  it('breaks a long text onto a second line', () => {
    const text = 'Waiting for upload from Annabella-Marie (Pixel 8 Pro), 40 %'
    const svg = decodeURIComponent(placeholderUrl('Torte', text).split(',').slice(1).join(','))
    expect(svg).toContain('>Waiting for upload from Annabella-Marie (Pixel 8<')
    expect(svg).toContain('>Pro), 40 %<')
  })
})
