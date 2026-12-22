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

import type { Bounds, Mesh as StlMesh } from '@/services/stl'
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
/** Back to the view of a model just opened (the model shown now). */
let frame = () => {}
const disposables: { dispose(): void }[] = []

/** Grid lines: every 10 mm, at most this many each way. */
const GRID_STEP = 10
const MAX_GRID_LINES = 100
/** Where the camera looks from, at first and after "Reset the view". */
const DIRECTION = new Vector3(1, -1.4, 1).normalize()

function colors() {
  const { colors: c, dark } = theme.current.value
  // the primary of the light theme is dark: lighter, so that the shading shows
  const model = new Color(String(c.primary))
  if (!dark) model.lerp(new Color(0xffffff), 0.15)
  return { model, grid: new Color(String(c['on-surface'])) }
}

/** The model as three.js geometry, centred over the grid and standing on it. */
function geometryOf(mesh: StlMesh, bounds: Bounds): BufferGeometry {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3))
  geometry.translate(
    -(bounds.min[0] + bounds.max[0]) / 2,
    -(bounds.min[1] + bounds.max[1]) / 2,
    -bounds.min[2],
  )
  return geometry
}

/** A grid of 10 mm squares (more when large) under a model of this size. */
function gridOf(size: readonly number[]): GridHelper {
  const span = Math.max(size[0]!, size[1]!) * 1.5
  const step = Math.max(GRID_STEP, Math.ceil(span / MAX_GRID_LINES / GRID_STEP) * GRID_STEP)
  const lines = Math.max(2, Math.ceil(span / step))
  const grid = new GridHelper(lines * step, lines)
  grid.rotation.x = Math.PI / 2
  const gridMaterial = grid.material as LineBasicMaterial
  gridMaterial.transparent = true
  gridMaterial.opacity = 0.25
  return grid
}

/** For tests (unit and end to end): where the camera is and looks, rounded. */
const view = ref('')
// eslint-disable-next-line vue/no-setup-props-reactivity-loss -- set again with each new mesh
const triangles = ref(props.mesh.triangles)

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

  let bounds = boundsOf(props.mesh)
  let size = sizeOf(bounds)
  const material = new MeshStandardMaterial({ roughness: 0.6, metalness: 0.05 })
  const model = new Mesh(geometryOf(props.mesh, bounds), material)
  let grid = gridOf(size)
  const scene = new Scene()
  scene.add(model, grid)

  scene.add(new HemisphereLight(0xffffff, 0x404040, 1.5))
  const camera = new PerspectiveCamera(40, 1, 0.1, 10)
  camera.up.set(0, 0, 1)
  // the light comes from over the shoulder of whoever looks
  const light = new DirectionalLight(0xffffff, 2)
  light.position.set(0.6, 0.8, 1)
  light.target.position.set(0, 0, -1)
  camera.add(light, light.target)
  scene.add(camera)

  controls = new OrbitControls(camera, renderer.domElement)

  const paint = () => {
    const { model: modelColor, grid: lineColor } = colors()
    material.color.copy(modelColor)
    ;(grid.material as LineBasicMaterial).color.copy(lineColor)
  }
  paint()
  const round = (v: Vector3) => [v.x, v.y, v.z].map((n) => n.toFixed(1)).join(',')
  draw = () => {
    renderer?.render(scene, camera)
    view.value = `${round(camera.position)};${round(controls!.target)}`
  }

  /**
   * The near and far planes, so that the whole model shows from this far: near may come closer
   * and far go further, never the other way, so that the view kept still shows all of it.
   */
  const reach = (distance: number) => {
    camera.near = Math.min(camera.near, distance / 100)
    camera.far = Math.max(camera.far, distance * 100)
  }
  frame = () => {
    const center = new Vector3(0, 0, size[2]! / 2)
    const distance = frameDistance(bounds, camera.fov, camera.aspect)
    controls!.target.copy(center)
    camera.position.copy(center).addScaledVector(DIRECTION, distance)
    camera.near = distance / 100
    camera.far = distance * 100
    camera.updateProjectionMatrix()
    controls!.update()
    draw()
  }

  const fit = () => {
    const width = el.clientWidth || 1
    const height = el.clientHeight || 1
    renderer!.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    draw()
  }
  fit()
  frame()
  controls.addEventListener('change', draw)
  observer = new ResizeObserver(fit)
  observer.observe(el)
  watch(
    () => theme.current.value.dark,
    () => {
      paint()
      draw()
    },
  )

  // A new version of the model (changed on the server): in place, the view stays where the
  // person turned it, also the point it turns around (`controls.target`, the centre of the old
  // model). "Reset the view" frames and centres the new model.
  watch(
    () => props.mesh,
    (mesh) => {
      bounds = boundsOf(mesh)
      size = sizeOf(bounds)
      model.geometry.dispose()
      model.geometry = geometryOf(mesh, bounds)
      scene.remove(grid)
      grid.geometry.dispose()
      ;(grid.material as LineBasicMaterial).dispose()
      grid = gridOf(size)
      scene.add(grid)
      paint()
      reach(frameDistance(bounds, camera.fov, camera.aspect))
      camera.updateProjectionMatrix()
      triangles.value = mesh.triangles
      draw()
    },
  )
  disposables.push(
    { dispose: () => model.geometry.dispose() },
    material,
    { dispose: () => (grid.material as LineBasicMaterial).dispose() },
    { dispose: () => grid.geometry.dispose() },
  )
})

/** Back to the view of the model as it opened. */
function reset(): void {
  frame()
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
  <div class="stl-viewer" data-testid="stl-viewer" :data-view="view" :data-triangles="triangles">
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
