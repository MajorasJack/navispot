import 'server-only'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import type { AddTarget, LidarrAddOptions } from './client'
import type { ReleaseMode } from './types'

type MetadataProfile = LidarrAddOptions['metadataProfiles'][number]

const withoutTrailingSlashes = (path: string): string => path.replace(/\/+$/, '')

const missing = (kind: string, name: string): { error: string } => ({
  error: `Lidarr has no ${kind} called "${name}"`,
})

/**
 * Chooses where and how Lidarr should add an artist: the preferred root folder
 * and profiles when they exist, otherwise the first of each. Singles need a
 * metadata profile that allows them, so one is substituted when necessary.
 * Returns an `error` describing what is missing instead of guessing.
 */
export const chooseAddTarget = (
  options: LidarrAddOptions,
  preferences: LidarrAddPreferences,
  mode: ReleaseMode,
): AddTarget | { error: string } => {
  if (options.rootFolders.length === 0) {
    return { error: 'Lidarr has no root folder' }
  }

  const rootFolderPath =
    preferences.rootFolder === null
      ? options.rootFolders[0]
      : options.rootFolders.find(
          (path) => withoutTrailingSlashes(path) === withoutTrailingSlashes(preferences.rootFolder ?? ''),
        )
  if (rootFolderPath === undefined) {
    return missing('root folder', preferences.rootFolder ?? '')
  }

  const qualityProfile =
    preferences.qualityProfile === null
      ? options.qualityProfiles[0]
      : options.qualityProfiles.find(({ name }) => name === preferences.qualityProfile)
  if (qualityProfile === undefined) {
    return preferences.qualityProfile === null
      ? { error: 'Lidarr has no quality profile' }
      : missing('quality profile', preferences.qualityProfile)
  }

  const preferredMetadataProfile: MetadataProfile | undefined =
    preferences.metadataProfile === null
      ? options.metadataProfiles[0]
      : options.metadataProfiles.find(({ name }) => name === preferences.metadataProfile)
  if (preferredMetadataProfile === undefined) {
    return preferences.metadataProfile === null
      ? { error: 'Lidarr has no metadata profile' }
      : missing('metadata profile', preferences.metadataProfile)
  }

  const metadataProfile =
    mode === 'single' && !preferredMetadataProfile.allowsSingles
      ? options.metadataProfiles.find(({ allowsSingles }) => allowsSingles)
      : preferredMetadataProfile
  if (metadataProfile === undefined) {
    return { error: 'No Lidarr metadata profile allows singles' }
  }

  return { rootFolderPath, qualityProfileId: qualityProfile.id, metadataProfileId: metadataProfile.id }
}
