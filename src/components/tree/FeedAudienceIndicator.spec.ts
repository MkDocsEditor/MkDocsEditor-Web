import { flushPromises } from '@vue/test-utils'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { FeedAudience } from '@/api'
import type { Audience, AudienceItem } from '@/stores/feedAudiences'
import { audienceServer, folderAudience } from '@/test/feedAudiences'
import { mountWithPlugins } from '@/test/mount'

import FeedAudienceAvatars from './FeedAudienceAvatars.vue'
import FeedAudienceIndicator from './FeedAudienceIndicator.vue'
import FeedAudienceMark from './FeedAudienceMark.vue'

const q = (selector: string) => document.querySelector<HTMLElement>(selector)

const matchMedia = window.matchMedia

/** A window this wide; the setup's matchMedia matches nothing, which Vuetify takes for a phone. */
function resize(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  window.matchMedia = (query: string) => {
    const min = /min-width:\s*(\d+)px/.exec(query)
    return Object.assign(matchMedia(query), {
      matches: min !== null && width >= Number(min[1]),
    })
  }
}

describe('feed audience marks', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    resize(1280)
  })
  afterEach(() => {
    document.body.innerHTML = ''
    window.matchMedia = matchMedia
  })

  async function avatars(audience: Audience, role: 'editor' | 'reader' = 'editor') {
    await audienceServer({ role })
    return mountWithPlugins(FeedAudienceAvatars, {
      pinia: getActivePinia(),
      props: { audience },
    })
  }

  describe('avatars', () => {
    it('shows three people, then how many more', async () => {
      const { wrapper } = await avatars(['u-anna', 'ben', 'cleo', 'dora', 'emil'])
      expect(wrapper.findAll('.v-avatar')).toHaveLength(4)
      expect(wrapper.text()).toContain('+2')
    })

    it('shows readers, who get no names, a count', async () => {
      const { wrapper } = await avatars(['u-anna', 'ben'], 'reader')
      expect(wrapper.text()).toContain('+2')
      expect(wrapper.find('[data-testid="feed-audience-nobody"]').exists()).toBe(false)
    })

    it('shows everyone as a group, not as nobody', async () => {
      const { wrapper } = await avatars('everyone')
      expect(wrapper.find('[data-testid="feed-audience-everyone"]').exists()).toBe(true)
      expect(wrapper.find('[data-testid="feed-audience-nobody"]').exists()).toBe(false)
    })

    it('shows nobody as an empty, dashed person', async () => {
      const { wrapper } = await avatars([])
      const nobody = wrapper.get('[data-testid="feed-audience-nobody"]')
      expect(nobody.classes()).toContain('feed-audience-avatars__nobody')
      expect(wrapper.find('[data-testid="feed-audience-everyone"]').exists()).toBe(false)
    })
  })

  describe('in the tree', () => {
    async function marks(audiences: FeedAudience[]) {
      const server = await audienceServer({ audiences })
      const mark = async (id: string) => {
        const { wrapper } = await mountWithPlugins(FeedAudienceMark, {
          pinia: getActivePinia(),
          props: { item: server.tree.get(id) as AudienceItem },
        })
        return wrapper.find('[data-testid="feed-audience-mark"]')
      }
      return { server, mark }
    }

    it('marks only where a setting is set, not what inherits it', async () => {
      const { mark } = await marks([folderAudience('s-kuchen', ['ben'])])
      expect((await mark('s-kuchen')).attributes('title')).toBe('Activity shown to Ben')
      expect((await mark('d-apfel')).exists()).toBe(false)
      // a folder above a setting stays plain, also while collapsed
      expect((await mark('s-rezepte')).exists()).toBe(false)
    })

    it('marks an own Everyone below a restricted folder with a group, and nobody dashed', async () => {
      const { mark } = await marks([
        folderAudience('s-rezepte', ['ben']),
        folderAudience('s-kuchen', 'everyone'),
        folderAudience('s-urlaub', []),
      ])
      const everyone = await mark('s-kuchen')
      expect(everyone.attributes('title')).toBe('Activity shown to everyone')
      expect(everyone.find('[data-testid="feed-audience-everyone"]').exists()).toBe(true)
      const nobody = await mark('s-urlaub')
      expect(nobody.attributes('title')).toBe('Activity shown to nobody')
      expect(nobody.find('[data-testid="feed-audience-nobody"]').exists()).toBe(true)
    })
  })

  describe('indicator', () => {
    async function indicator(audiences: FeedAudience[], props: Record<string, unknown> = {}) {
      const server = await audienceServer({ audiences })
      const { wrapper } = await mountWithPlugins(FeedAudienceIndicator, {
        pinia: getActivePinia(),
        props: { item: server.tree.get('s-kuchen') as AudienceItem, ...props },
      })
      await flushPromises()
      return { server, wrapper }
    }

    it('on a desktop: the avatars with an activity icon, the choice in a popover', async () => {
      const { wrapper } = await indicator([folderAudience('s-rezepte', ['ben'])])
      const button = wrapper.get('[data-testid="feed-audience-indicator"]')
      expect(button.find('.v-icon').exists()).toBe(true)
      expect(button.text()).not.toContain('Activity shown to')
      await button.trigger('click')
      await flushPromises()
      expect(q('.v-menu [data-testid="feed-audience-editor"]')).not.toBeNull()
      wrapper.unmount()
    })

    it('on a phone: only the avatars, the choice in a bottom sheet', async () => {
      resize(390)
      const { wrapper } = await indicator([folderAudience('s-rezepte', ['ben'])])
      const button = wrapper.get('[data-testid="feed-audience-indicator"]')
      expect(button.findAll('.v-icon')).toHaveLength(0)
      expect(button.text()).not.toContain('Activity shown to')
      await button.trigger('click')
      await flushPromises()
      expect(q('.v-bottom-sheet [data-testid="feed-audience-editor"]')).not.toBeNull()
      wrapper.unmount()
    })

    it('in a header: the words and the names', async () => {
      const { wrapper } = await indicator([folderAudience('s-rezepte', ['ben'])], {
        labelled: true,
      })
      expect(wrapper.get('[data-testid="feed-audience-indicator"]').text()).toMatch(
        /Activity shown to.*Ben/,
      )
      wrapper.unmount()
    })

    it('stays while its popover is open, also when a tap takes the setting away', async () => {
      const { wrapper } = await indicator([folderAudience('s-kuchen', ['ben'])], { own: true })
      await wrapper.get('[data-testid="feed-audience-indicator"]').trigger('click')
      await flushPromises()
      q('[data-testid="feed-audience-inherit"]')!.click()
      await flushPromises()
      expect(wrapper.find('[data-testid="feed-audience-indicator"]').exists()).toBe(true)
      expect(q('[data-testid="feed-audience-editor"]')).not.toBeNull()
      // without a mark of its own it still says whom
      expect(wrapper.get('[data-testid="feed-audience-indicator"]').attributes('aria-label')).toBe(
        'Activity shown to everyone',
      )
      // closed: what has no setting of its own shows nothing on its card
      await wrapper.get('[data-testid="feed-audience-indicator"]').trigger('click')
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      await flushPromises()
      expect(wrapper.find('[data-testid="feed-audience-indicator"]').exists()).toBe(false)
      wrapper.unmount()
    })
  })
})
