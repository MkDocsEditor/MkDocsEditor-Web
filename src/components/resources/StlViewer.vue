<script setup lang="ts">
import { mdiCrosshairsGps } from '@mdi/js'
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  GridHelper,
  HemisphereLight,
  LineBasicMaterial,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useTheme } from 'vuetify'

import type { Mesh as StlMesh } from '@/services/stl'
import { boundsOf, frameDistance, sizeOf } from '@/services/stl'

/**
 * A 3D model, to turn (drag), zoom (wheel, pinch) and move (right drag, two fingers). It stands
 * on a grid of 10 mm squares, Z up as slicers show it, in the colours of the theme. Loaded only
 * with a model (three.js is large); draws only when something changed, so nothing moves by
 * itself. Its GL context is freed when it goes.
 */
const props = defineProps<{ mesh: StlMesh }>()
const emit = defineEmits<{ failed: [] }>()

const host = ref<HTMLDivElement | null>(null)
const theme = useTheme()

let renderer: WebGLRenderer | null = null
let controls: OrbitControls | null = null
let observer: ResizeObserver | null = null
let draw = () => {}
const disposables: { dispose(): void }[] = []

/** Grid lines: every 10 mm, at most this many each way. */
const GRID_STEP = 10
const MAX_GRID_LINES = 100

function colors() {
  const { colors: c, dark } = theme.current.value
  // the primary of the light theme is dark: lighter, so that the shading shows
  const model = new Color(String(c.primary))
  if (!dark) model.lerp(new Color(0xffffff), 0.15)
  return { model, grid: new Color(String(c['on-surface'])) }
}

onMounted(() => {
  const el = host.value!
  try {
    renderer = new WebGLRenderer({ antialias: true, alpha: true })
  } catch {
    emit('failed')
    return
  }
  renderer.setPixelRatio(window.devicePixelRatio)
  renderer.domElement.setAttribute('aria-label', '3D view of the model')
  renderer.domElement.setAttribute('role', 'img')
  el.appendChild(renderer.domElement)

  const bounds = boundsOf(props.mesh)
  const size = sizeOf(bounds)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(props.mesh.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(props.mesh.normals, 3))
  // centred over the grid, standing on it
  geometry.translate(
    -(bounds.min[0] + bounds.max[0]) / 2,
    -(bounds.min[1] + bounds.max[1]) / 2,
    -bounds.min[2],
  )
  const material = new MeshStandardMaterial({ roughness: 0.6, metalness: 0.05 })
  const scene = new Scene()
  scene.add(new Mesh(geometry, material))

  const span = Math.max(size[0], size[1]) * 1.5
  const step = Math.max(GRID_STEP, Math.ceil(span / MAX_GRID_LINES / GRID_STEP) * GRID_STEP)
  const lines = Math.max(2, Math.ceil(span / step))
  const grid = new GridHelper(lines * step, lines)
  grid.rotation.x = Math.PI / 2
  const gridMaterial = grid.material as LineBasicMaterial
  gridMaterial.transparent = true
  gridMaterial.opacity = 0.25
  scene.add(grid)

  scene.add(new HemisphereLight(0xffffff, 0x404040, 1.5))
  const camera = new PerspectiveCamera(40, 1, 0.1, 10)
  camera.up.set(0, 0, 1)
  // the light comes from over the shoulder of whoever looks
  const light = new DirectionalLight(0xffffff, 2)
  light.position.set(0.6, 0.8, 1)
  light.target.position.set(0, 0, -1)
  camera.add(light, light.target)
  scene.add(camera)

  const center = new Vector3(0, 0, size[2] / 2)
  const direction = new Vector3(1, -1.4, 1).normalize()
  controls = new OrbitControls(camera, renderer.domElement)
  controls.target.copy(center)

  const paint = () => {
    const { model, grid: lineColor } = colors()
    material.color.copy(model)
    gridMaterial.color.copy(lineColor)
  }
  paint()
  draw = () => renderer?.render(scene, camera)

  const fit = (first: boolean) => {
    const width = el.clientWidth || 1
    const height = el.clientHeight || 1
    renderer!.setSize(width, height, false)
    camera.aspect = width / height
    if (first) {
      const distance = frameDistance(bounds, camera.fov, camera.aspect)
      camera.position.copy(center).addScaledVector(direction, distance)
      camera.near = distance / 100
      camera.far = distance * 100
      controls!.update()
      controls!.saveState()
    }
    camera.updateProjectionMatrix()
    draw()
  }
  fit(true)
  controls.addEventListener('change', draw)
  observer = new ResizeObserver(() => fit(false))
  observer.observe(el)
  watch(
    () => theme.current.value.dark,
    () => {
      paint()
      draw()
    },
  )
  disposables.push(geometry, material, gridMaterial, grid.geometry)
})

/** Back to the view it opened with. */
function reset(): void {
  controls?.reset()
  draw()
}

onBeforeUnmount(() => {
  observer?.disconnect()
  controls?.dispose()
  for (const d of disposables) d.dispose()
  if (renderer) {
    renderer.dispose()
    renderer.forceContextLoss()
    renderer.domElement.remove()
  }
  renderer = null
})
</script>

<template>
  <div class="stl-viewer" data-testid="stl-viewer">
    <div ref="host" class="stl-viewer__canvas" />
    <v-btn
      :icon="mdiCrosshairsGps"
      size="small"
      variant="outlined"
      class="stl-viewer__reset"
      title="Reset the view"
      aria-label="Reset the view"
      data-testid="stl-reset"
      @click="reset"
    />
  </div>
</template>

<style scoped>
.stl-viewer {
  position: relative;
  height: 60vh;
  min-height: 280px;
  border-radius: var(--md-sys-shape-corner-small);
  background: rgb(var(--v-theme-surface-light));
  overflow: hidden;
}
.stl-viewer__canvas,
.stl-viewer__canvas :deep(canvas) {
  width: 100%;
  height: 100%;
  display: block;
  touch-action: none;
}
.stl-viewer__reset {
  position: absolute;
  top: 8px;
  right: 8px;
  background: rgb(var(--v-theme-surface));
}
</style>
