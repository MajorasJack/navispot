import { describe, expect, it } from 'vitest'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { chooseAddTarget } from './add-target'
import type { LidarrAddOptions } from './client'

const noPreferences: LidarrAddPreferences = { rootFolder: null, qualityProfile: null, metadataProfile: null }

const buildOptions = (overrides: Partial<LidarrAddOptions> = {}): LidarrAddOptions => ({
  rootFolders: ['/music', '/archive'],
  qualityProfiles: [
    { id: 1, name: 'Any' },
    { id: 2, name: 'Lossless' },
  ],
  metadataProfiles: [
    { id: 10, name: 'Albums only', allowsSingles: false },
    { id: 11, name: 'Everything', allowsSingles: true },
  ],
  ...overrides,
})

describe('chooseAddTarget', () => {
  it('falls back to the first root folder and profiles without preferences', () => {
    expect(chooseAddTarget(buildOptions(), noPreferences, 'full-release')).toEqual({
      rootFolderPath: '/music',
      qualityProfileId: 1,
      metadataProfileId: 10,
    })
  })

  it('uses the preferred root folder when it is listed', () => {
    const target = chooseAddTarget(buildOptions(), { ...noPreferences, rootFolder: '/archive' }, 'full-release')

    expect(target).toMatchObject({ rootFolderPath: '/archive' })
  })

  it('matches the preferred root folder ignoring trailing slashes', () => {
    const target = chooseAddTarget(buildOptions(), { ...noPreferences, rootFolder: '/archive/' }, 'full-release')

    expect(target).toMatchObject({ rootFolderPath: '/archive' })
  })

  it('uses the preferred quality profile by name', () => {
    const target = chooseAddTarget(buildOptions(), { ...noPreferences, qualityProfile: 'Lossless' }, 'full-release')

    expect(target).toMatchObject({ qualityProfileId: 2 })
  })

  it('uses the preferred metadata profile by name', () => {
    const target = chooseAddTarget(buildOptions(), { ...noPreferences, metadataProfile: 'Everything' }, 'full-release')

    expect(target).toMatchObject({ metadataProfileId: 11 })
  })

  it('moves to the first profile that allows singles when the first one does not', () => {
    expect(chooseAddTarget(buildOptions(), noPreferences, 'single')).toMatchObject({ metadataProfileId: 11 })
  })

  it('moves to a profile that allows singles when the preferred one does not', () => {
    const target = chooseAddTarget(buildOptions(), { ...noPreferences, metadataProfile: 'Albums only' }, 'single')

    expect(target).toMatchObject({ metadataProfileId: 11 })
  })

  it('keeps a preferred profile that already allows singles', () => {
    const options = buildOptions({
      metadataProfiles: [
        { id: 10, name: 'Albums only', allowsSingles: false },
        { id: 11, name: 'Everything', allowsSingles: true },
        { id: 12, name: 'Also singles', allowsSingles: true },
      ],
    })

    const target = chooseAddTarget(options, { ...noPreferences, metadataProfile: 'Also singles' }, 'single')

    expect(target).toMatchObject({ metadataProfileId: 12 })
  })

  it('does not require singles for the full release mode', () => {
    const options = buildOptions({ metadataProfiles: [{ id: 10, name: 'Albums only', allowsSingles: false }] })

    expect(chooseAddTarget(options, noPreferences, 'full-release')).toMatchObject({ metadataProfileId: 10 })
  })

  it('errors when Lidarr has no root folder', () => {
    expect(chooseAddTarget(buildOptions({ rootFolders: [] }), noPreferences, 'full-release')).toEqual({
      error: 'Lidarr has no root folder',
    })
  })

  it('errors when the preferred root folder is not listed', () => {
    expect(chooseAddTarget(buildOptions(), { ...noPreferences, rootFolder: '/nope' }, 'full-release')).toEqual({
      error: 'Lidarr has no root folder called "/nope"',
    })
  })

  it('errors when the preferred quality profile does not exist', () => {
    expect(chooseAddTarget(buildOptions(), { ...noPreferences, qualityProfile: 'Nope' }, 'full-release')).toEqual({
      error: 'Lidarr has no quality profile called "Nope"',
    })
  })

  it('errors when the preferred metadata profile does not exist', () => {
    expect(chooseAddTarget(buildOptions(), { ...noPreferences, metadataProfile: 'Nope' }, 'full-release')).toEqual({
      error: 'Lidarr has no metadata profile called "Nope"',
    })
  })

  it('errors when singles are wanted and no profile allows them', () => {
    const options = buildOptions({ metadataProfiles: [{ id: 10, name: 'Albums only', allowsSingles: false }] })

    expect(chooseAddTarget(options, noPreferences, 'single')).toEqual({
      error: 'No Lidarr metadata profile allows singles',
    })
  })
})
