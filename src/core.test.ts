/// <reference types="node" />
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'
import { Bone, Matrix4 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import {
  ALS_DEFAULT_MANTLING_SETTINGS_BY_TYPE,
  ALS_STANDING_CAPSULE_HALF_HEIGHT,
  AlsRemoteCharacter,
  createAlsAnimation,
  type AlsCharacterSnapshot,
  type LocalPoseBuffer,
  type RigBone,
} from './core'

const FORBIDDEN_PACKAGES = [
  'react',
  'react-dom',
  '@react-three/fiber',
  '@react-three/drei',
  '@react-three/rapier',
  '@dimforge/rapier3d-compat',
]

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier)
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, 'index.ts'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function collectTransitiveRuntimeImports(entryFile: string) {
  const visited = new Set<string>()
  const externalPackages = new Map<string, string[]>()
  const rawImports: Array<{ from: string; specifier: string }> = []

  function recordSpecifier(fromFile: string, specifier: string) {
    if (specifier.includes('?raw')) {
      rawImports.push({ from: path.relative(process.cwd(), fromFile), specifier })
    }
    if (specifier.startsWith('.')) {
      const resolved = resolveLocalModule(fromFile, specifier.split('?')[0])
      if (resolved) walk(resolved)
      return
    }
    const importers = externalPackages.get(specifier) ?? []
    importers.push(path.relative(process.cwd(), fromFile))
    externalPackages.set(specifier, importers)
  }

  function walk(file: string) {
    if (visited.has(file)) return
    visited.add(file)
    if (file.endsWith('.json')) return
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)

    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause
        const isTypeOnly = Boolean(clause?.isTypeOnly) || (
          !clause?.name
          && Boolean(clause?.namedBindings)
          && ts.isNamedImports(clause!.namedBindings!)
          && clause!.namedBindings!.elements.length > 0
          && clause!.namedBindings!.elements.every(element => element.isTypeOnly)
        )
        if (!isTypeOnly) recordSpecifier(file, node.moduleSpecifier.text)
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const isTypeOnly = Boolean(node.isTypeOnly) || (
          Boolean(node.exportClause)
          && ts.isNamedExports(node.exportClause!)
          && node.exportClause!.elements.length > 0
          && node.exportClause!.elements.every(element => element.isTypeOnly)
        )
        if (!isTypeOnly) recordSpecifier(file, node.moduleSpecifier.text)
      } else if (
        ts.isCallExpression(node)
        && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length === 1
        && ts.isStringLiteral(node.arguments[0])
      ) {
        recordSpecifier(file, node.arguments[0].text)
      }
      ts.forEachChild(node, visit)
    }

    visit(source)
  }

  walk(entryFile)
  return { visited, externalPackages, rawImports }
}

it('keeps src/core.ts free of React, R3F, drei, Rapier, and Vite-only raw imports', () => {
  const { visited, externalPackages, rawImports } = collectTransitiveRuntimeImports(
    path.resolve('src/core.ts'),
  )
  expect(visited.size).toBeGreaterThan(50)
  const packages = [...externalPackages.keys()].sort()
  for (const forbidden of FORBIDDEN_PACKAGES) {
    expect(packages.some(pkg => pkg === forbidden || pkg.startsWith(`${forbidden}/`))).toBe(false)
  }
  expect(packages).toEqual(['three'])
  expect(rawImports).toEqual([])
})

async function loadSkmAlsRig() {
  const bytes = readFileSync(new URL('../public/assets/skm-als.glb', import.meta.url))
  const gltf = await new GLTFLoader().parseAsync(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    '',
  )
  const bones: RigBone[] = []
  const indices = new Map<Bone, number>()
  gltf.scene.traverse(node => {
    if (!(node instanceof Bone)) return
    const parent = node.parent instanceof Bone ? (indices.get(node.parent) ?? -1) : -1
    indices.set(node, bones.length)
    bones.push({
      name: node.name,
      parent,
      translation: [node.position.x, node.position.y, node.position.z],
      rotation: [node.quaternion.x, node.quaternion.y, node.quaternion.z, node.quaternion.w],
      scale: [node.scale.x, node.scale.y, node.scale.z],
    })
  })
  return { bones, animations: gltf.animations }
}

function expectFiniteUnitRotations(pose: LocalPoseBuffer) {
  expect(pose.data.every(Number.isFinite)).toBe(true)
  for (let i = 0; i < pose.boneCount; i++) {
    const r = pose.rotations
    const length = Math.hypot(r[i * 4], r[i * 4 + 1], r[i * 4 + 2], r[i * 4 + 3])
    expect(Math.abs(length - 1)).toBeLessThan(1e-3)
  }
}

function maxPoseDelta(a: ArrayLike<number>, b: ArrayLike<number>) {
  let max = 0
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]))
  return max
}

it('evaluates renderer-free ALS poses from snapshots alone via createAlsAnimation', async () => {
  const { bones, animations } = await loadSkmAlsRig()
  const animation = createAlsAnimation(bones, animations)
  const driver = new AlsRemoteCharacter()
  const model = new Matrix4().identity().elements

  const snapshot = (frame: number): AlsCharacterSnapshot => ({
    t: frame / 60,
    seq: frame,
    pos: [(frame / 60) * 3.75, ALS_STANDING_CAPSULE_HALF_HEIGHT, 0],
    vel: [3.75, 0, 0],
    actorYaw: 0,
    viewYaw: 0,
    viewPitch: 0,
    gait: 'running',
    stance: 'standing',
    rotationMode: 'viewDirection',
    aiming: false,
    locomotionMode: 'grounded',
    overlay: 'rifle',
    action: 'none',
    actionSeq: 0,
    animation: {
      hasInput: true,
      inputYaw: 0,
      crouchingAmount: 0,
    },
  })

  const initialData = Float32Array.from(animation.pose.data)
  for (let frame = 0; frame < 15; frame++) {
    driver.apply(snapshot(frame))
    animation.refresh(1 / 60, driver, model)
  }

  expect(animation.boneNames.length).toBe(bones.length)
  expect(animation.pose.data.every(Number.isFinite)).toBe(true)
  expect(Number.isFinite(animation.rotationYawSpeed())).toBe(true)
  expect(animation.pose.data.some((value, index) => Math.abs(value - initialData[index]) > 1e-3)).toBe(true)
})

it('lets a renderer-free host play, scrub, and stop the ALS mantling montage', async () => {
  const { bones, animations } = await loadSkmAlsRig()
  const animation = createAlsAnimation(bones, animations)
  const driver = new AlsRemoteCharacter()
  const model = new Matrix4().identity().elements
  const settings = ALS_DEFAULT_MANTLING_SETTINGS_BY_TYPE.Low
  const dt = 1 / 60

  let seq = 0
  const step = (action: AlsCharacterSnapshot['action'], actionSeq: number) => {
    driver.apply({
      t: seq / 60,
      seq: seq++,
      pos: [0, ALS_STANDING_CAPSULE_HALF_HEIGHT, 0],
      vel: [0, 0, 0],
      actorYaw: 0,
      viewYaw: 0,
      viewPitch: 0,
      gait: 'walking',
      stance: 'standing',
      rotationMode: 'viewDirection',
      aiming: false,
      locomotionMode: 'grounded',
      overlay: 'default',
      action,
      actionSeq,
      animation: { hasInput: false, inputYaw: 0, crouchingAmount: 0 },
    })
    animation.refresh(dt, driver, model)
  }

  for (let frame = 0; frame < 30; frame++) step('none', 0)
  expectFiniteUnitRotations(animation.pose)
  const idle = Float32Array.from(animation.pose.data)

  expect(animation.mantlingMontage.play(settings, 0)).not.toBeNull()
  const mantleFrames = Math.floor((settings.Montage.PlayLength * 0.5) / dt)
  let peakDelta = 0
  for (let frame = 1; frame <= mantleFrames; frame++) {
    expect(animation.mantlingMontage.montageSetPosition(settings, frame * dt)).toBe(true)
    step('mantle', 1)
    expectFiniteUnitRotations(animation.pose)
    peakDelta = Math.max(peakDelta, maxPoseDelta(animation.pose.data, idle))
  }
  expect(peakDelta).toBeGreaterThan(0.05)

  expect(animation.mantlingMontage.montageStop(settings, settings.Montage.BlendOut.BlendTime)).toBe(true)
  const blendOutFrames = Math.ceil(settings.Montage.BlendOut.BlendTime / dt) + 30
  for (let frame = 0; frame < blendOutFrames; frame++) {
    step('none', 1)
    expectFiniteUnitRotations(animation.pose)
  }
  expect(animation.mantlingMontage.montageSetPosition(settings, 0)).toBe(false)
  expect(maxPoseDelta(animation.pose.data, idle)).toBeLessThan(peakDelta)
})
