import type { ResourceModel } from '@/api'
import { downloadUrl } from '@/services/clipboard'
import { resourceObjectUrl } from '@/services/resourceUrls'
import { useNotifyStore } from '@/stores/notify'
import { useTransfersStore } from '@/stores/transfers'

/**
 * Saves a file under its own name: loaded with progress (the transfers list), then handed to the
 * browser. A failure says so, with a retry.
 */
export async function downloadResource(item: ResourceModel): Promise<void> {
  try {
    const url = await useTransfersStore().track(`Downloading “${item.name}”`, (t) =>
      resourceObjectUrl(item, t.progress),
    )
    downloadUrl(item.name, url)
  } catch (error) {
    useNotifyStore().error(error, 'Download failed', () => void downloadResource(item))
  }
}
