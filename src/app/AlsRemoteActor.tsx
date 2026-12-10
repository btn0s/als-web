import type { AlsGroundPredictionCapsuleSweep } from '../als/State/AlsInAirState'
import type { ConsumerOverlayStates } from '../als/AnimGraph/consumerOverlayStates'
import { ALS_RAGDOLLING_SETTINGS, type AlsRagdollingSettings } from '../als/Settings/AlsRagdollingSettings'
import { createAlsCharacter } from '../als/AlsCharacter'
import { notifyAlsAnimNotifyStateSetLocomotionActionBegin, notifyAlsAnimNotifyStateSetLocomotionActionEnd } from '../als/Notifies/AlsAnimNotifyState_SetLocomotionAction'
import { useAlsRagdoll } from './useAlsRagdoll'
import { ALS_CHARACTER_COLLISION_GROUPS, type AlsRagdollHandle } from '../engine/rapierAlsRagdoll'
export type { AlsRagdollHandle, AlsRagdollStartOptions, AlsRagdollImpulse } from '../engine/rapierAlsRagdoll'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useFrame } from '@react-three/fiber'
import { CapsuleCollider, RigidBody, useRapier } from '@react-three/rapier'
import type { RapierCollider, RapierRigidBody } from '@react-three/rapier'
import { Group } from 'three'
import { clone } from 'three/addons/utils/SkeletonUtils.js'
import { createWorkerAnimation } from './workerAnimation'
import type { AlsAnimationClock } from '../als/AlsAnimationInstance'
import type { AlsControlRigFootOffsetTrace } from '../als/AnimGraph/CR_Als'
import { AlsRemoteCharacter } from '../als/AlsRemoteCharacter'
import { resolveAlsAnimationLod, selectAlsAnimationInterval, type AlsAnimationLodSource } from '../engine/animationUpdateRate'
import type { AlsCharacterSnapshot } from '../als/AlsCharacterSnapshot'
import { AlsSnapshotBuffer } from '../als/AlsSnapshotBuffer'
import {
  ALS_CAPSULE_RADIUS, ALS_STANDING_CAPSULE_HALF_HEIGHT, ALS_CROUCHING_CAPSULE_HALF_HEIGHT,
  resolveAlsMeshRootRelativeY,
} from '../als/AlsCharacter.hooks'
import { ALS_MANTLING_SETTINGS } from '../als/Settings/AlsMantlingSettings'
import { getWorldDeltaTime, type WorldTimeState } from '../engine/timeDilation'
import { ALS_ROLLING_MONTAGE } from '../als/AnimGraph/rolling'
import { ALS_ROLLING_SETTINGS } from '../als/Settings/AlsRollingSettings'
import { ALS_FRAME_PRIORITY } from '../engine/alsFramePipeline'
import { createRapierAlsCapsuleSweep } from '../engine/rapierAlsCapsuleSweep'
import { createRapierAlsControlRigFootTrace } from '../engine/rapierAlsControlRigFootTrace'
import { setRapierAlsStanceCapsules } from '../engine/rapierAlsStanceCapsules'
import { ALS_MESH_COMPONENT_YAW_RADIANS, unrealYawDegreesToThreeRadians } from '../engine/unrealCoordinateSpace'
import { isPistolOverlayMode } from '../als/AnimGraph/overlayMode'
import { readAlsCharacterGltf } from './AlsCharacterGltf'
import { PistolOverlayObject, RifleOverlayObject } from './AlsOverlayObjects'

export interface AlsRemoteActorProps {
  /** Replace the displayed mesh while retaining the independently animated source skeleton.
   * Called inside the authored mesh-component basis. The consumer owns target resources. */
  renderCharacter?: (scene: import('three').Object3D) => React.ReactNode
  /** Consumers with their own collision authority may disable cosmetic actor contacts. */
  collisionGroups?: number
  onAnimationClock?: (clock: AlsAnimationClock) => void
  overlayStates?: ConsumerOverlayStates
  renderOverlayObject?: (scene: import('three').Object3D) => React.ReactNode
  ragdollRef?: React.RefObject<AlsRagdollHandle | null>
  ragdollingSettings?: Partial<AlsRagdollingSettings>
  /** Own this in useMemo, push packets as they arrive. Exactly one actor consumes each buffer. */
  snapshots: AlsSnapshotBuffer
  /** Must return milliseconds in the snapshot timestamp domain. Defaults to performance.now(). */
  now?: () => number
  offset?: readonly [number, number, number]
  footIk?: boolean
  /** Disable cosmetic landing anticipation when an external simulation owns the body pose. */
  groundPrediction?: boolean
  animationLod?: AlsAnimationLodSource
  worldTime?: Readonly<WorldTimeState>
  /** Delivered once for each received actionSeq crossed by playback, including skipped poses. */
  onAction?: (snapshot: AlsCharacterSnapshot) => void
  onUnsupportedState?: (feature: string) => void
}
const clock = () => performance.now()
const origin = [0, 0, 0] as const
const warnUnsupported = (feature: string) => console.warn(`[AlsRemoteActor] Unsupported ${feature}`)

/** Full ALS graph, independent skeleton and kinematic collision capsule. Per remote cost:
 * one evaluator + pose/curve buffers + a skinned mesh (authored material-section draw calls)
 * + two capsules (one enabled). No controller,
 * local movement/floor/mantle sweeps, camera, audio, debug captures, or root-motion movement.
 * footIk=false removes foot terrain queries for distance LOD; the authored rig still evaluates.
 * Pose evaluation runs on a shared worker pool; the main thread publishes the latest completed
 * pose while workers evaluate the next frame. Snapshot/action clocks and collision stay current. Invisible actors without a visible shadow skip publication; worker poses stay warm for re-entry, and
 * critical actions still run at full rate. No measured millisecond budget is claimed.
 */
export function AlsRemoteActor({ renderCharacter, collisionGroups = ALS_CHARACTER_COLLISION_GROUPS, overlayStates, renderOverlayObject, snapshots, now = clock, offset = origin,
  footIk = true, groundPrediction = true, animationLod, worldTime, ragdollRef, ragdollingSettings, onAction, onAnimationClock, onUnsupportedState = warnUnsupported }: AlsRemoteActorProps) {
  const gltf = readAlsCharacterGltf()
  // Cached materials/clips are shared; each remote (including ghosts) owns its skeleton.
  const scene = useMemo(() => clone(gltf.scene), [gltf.scene])
  const { rapier, world } = useRapier()
  const body = useRef<RapierRigidBody>(null)
  const standing = useRef<RapierCollider>(null)
  const crouching = useRef<RapierCollider>(null)
  // Render separately from Rapier's interpolated object: network interpolation already owns
  // presentation. This avoids smoothing snapshots a second time at fixed physics frequency.
  const root = useRef<Group>(null)
  const character = useMemo(() => createAlsCharacter({ settings: {
    Ragdolling: { ...ALS_RAGDOLLING_SETTINGS, ...ragdollingSettings },
  } }), [ragdollingSettings])
  const driver = useMemo(() => new AlsRemoteCharacter({ character }), [character])
  const sweep = useMemo(() => createRapierAlsCapsuleSweep({ world,
    Capsule: rapier.Capsule, Ray: rapier.Ray,
    resolveExcludeRigidBody: () => body.current,
    filterFlags: rapier.QueryFilterFlags.EXCLUDE_SENSORS,
  }), [world, rapier])
  const predictGround = useRef(groundPrediction)
  predictGround.current = groundPrediction
  const predictionSweep = useCallback<AlsGroundPredictionCapsuleSweep>(
    query => predictGround.current ? sweep(query) : null, [sweep])
  const traceEnabled = useRef(footIk)
  const trace = useMemo(() => createRapierAlsControlRigFootTrace({ world,
    Ray: rapier.Ray, component: scene,
    queryFilterForChannel: () => ({ flags: rapier.QueryFilterFlags.EXCLUDE_SENSORS }),
    resolveExcludeRigidBody: () => body.current,
    getOwnerColliders: () => [standing.current, crouching.current].filter(
      (collider): collider is RapierCollider => collider !== null),
  }), [world, rapier, scene])
  const lodTrace = useMemo<AlsControlRigFootOffsetTrace>(
    () => (query) => traceEnabled.current ? trace(query) : null, [trace],
  )
  const animation = useMemo(() => createWorkerAnimation(scene, gltf.animations, overlayStates, lodTrace, predictionSweep),
    [scene, gltf.animations, predictionSweep, lodTrace, overlayStates])
  useEffect(() => animation.connect(), [animation])
  const ragdoll = useAlsRagdoll(character, animation, body, standing, crouching, ragdollRef, worldTime)
  const warned = useRef(new Set<string>())
  const active = useRef(false)
  const cosmeticRagdoll = useRef(false)
  const isRifleVisible = useCallback(
    () => active.current && driver.controls.overlayMode === 'Rifle', [driver],
  )
  const isPistolVisible = useCallback(
    () => active.current && isPistolOverlayMode(driver.controls.overlayMode), [driver],
  )
  const driverSnapshot = useRef<AlsCharacterSnapshot | null>(null)
  const mantleSettings = useRef<(typeof ALS_MANTLING_SETTINGS)[keyof typeof ALS_MANTLING_SETTINGS] | undefined>(undefined)

  useFrame(() => {
    traceEnabled.current = footIk
    if (!body.current || !root.current) return
    if (ragdoll.active) { cosmeticRagdoll.current = true; return }
    if (cosmeticRagdoll.current && driver.character.locomotionAction === 'GettingUp') {
      // A consumer-triggered cosmetic get-up owns presentation until its authored notify ends.
      // No state is sent back to the network actor.
      const position = body.current.translation()
      root.current.position.set(position.x, position.y + resolveAlsMeshRootRelativeY(
        driver.character.stance, driver.character.locomotionMode), position.z)
      root.current.rotation.y = unrealYawDegreesToThreeRadians(driver.character.actorYawAngle)
      root.current.updateWorldMatrix(true, true)
      return
    }
    cosmeticRagdoll.current = false
    const frame = snapshots.sample(now())
    if (!frame) {
      active.current = false
      driver.animationRate.reset()
      standing.current?.setEnabled(false)
      crouching.current?.setEnabled(false)
      root.current.visible = false
      return
    }
    const firstFrame = !active.current
    active.current = true
    const state = frame.state
    driverSnapshot.current = state
    state.pos = state.pos.map((value, axis) => value + offset[axis]) as [number, number, number]
    const result = driver.apply(state)
    for (const feature of result.unsupported) {
      if (!warned.current.has(feature)) { warned.current.add(feature); onUnsupportedState(feature) }
    }
    if (result.jumped) animation.jump()
    for (const event of frame.actions) {
      onAction?.(event)
      // A frame hitch may cross an entire old action. Deliver its event without resurrecting
      // a montage that the current replicated state says has already finished.
      if (event.actionSeq !== state.actionSeq || event.action !== state.action) continue
      if (event.action === 'roll') animation.rollingMontage.Montage_Play(
        ALS_ROLLING_SETTINGS.Montage, event.animation?.rolling
          ? event.animation.rolling.playRate / ALS_ROLLING_MONTAGE.RateScale : 1.3)
      if (event.action === 'mantle') {
        const settings = Object.values(ALS_MANTLING_SETTINGS).find(
          (candidate) => candidate.Name === event.animation?.mantle?.settings)
        if (settings) {
          mantleSettings.current = settings
          animation.mantlingMontage.play(settings, event.animation!.mantle!.position)
        } else if (!warned.current.has('mantle metadata')) {
          warned.current.add('mantle metadata')
          onUnsupportedState('mantle metadata: forward snapshot.animation.mantle to select the authored montage')
        }
      }
    }
    if (state.action !== 'mantle' && mantleSettings.current) {
      animation.mantlingMontage.montageStop(mantleSettings.current, 0.2)
      mantleSettings.current = undefined
    }
    setRapierAlsStanceCapsules(standing.current, crouching.current, driver.character.stance)
    if (firstFrame) body.current.setTranslation({ x: state.pos[0], y: state.pos[1], z: state.pos[2] }, true)
    body.current.setNextKinematicTranslation({ x: state.pos[0], y: state.pos[1], z: state.pos[2] })
    root.current.visible = animation.ready
    root.current.position.set(state.pos[0], state.pos[1] + resolveAlsMeshRootRelativeY(
      driver.character.stance, driver.character.locomotionMode), state.pos[2])
    root.current.rotation.y = unrealYawDegreesToThreeRadians(state.actorYaw)
    root.current.updateWorldMatrix(true, true)
  }, ALS_FRAME_PRIORITY.Character)

  useFrame((_, deltaRealTime) => {
    const delta = worldTime ? getWorldDeltaTime(worldTime, deltaRealTime) : deltaRealTime
    if (!active.current) return
    const critical = driverSnapshot.current?.action !== 'none' || ragdoll.active || cosmeticRagdoll.current
    const visibility = resolveAlsAnimationLod(animationLod)
    animation.publish(delta, critical || !visibility || selectAlsAnimationInterval(visibility) === 1)
    // Keep worker poses warm offscreen: a suddenly exposed actor must have a current pose
    // available before its asynchronous next-frame result can arrive. Publication still culls.
    const tick = driver.animationRate.next(delta, undefined, critical, false)
    if (!tick.update) return
    // Montage time comes from the same interpolated frame as position, including slow motion.
    const mantle = mantleSettings.current
    // Refresh advances the montage once, so the caller-provided clock is positioned before it.
    const snapshot = driverSnapshot.current?.animation?.mantle?.position
    if (mantle && snapshot !== undefined) {
      animation.mantlingMontage.montageSetPosition(mantle, Math.max(0, snapshot - tick.delta * mantle.Montage.RateScale))
    }
    const rolling = driverSnapshot.current?.animation?.rolling
    if (rolling) animation.setRollingPosition(Math.max(0, rolling.position - tick.delta * rolling.playRate))
    if (ragdoll.active || cosmeticRagdoll.current) {
      driver.controls.locomotionAction = driver.character.locomotionAction
      driver.controls.locomotionMode = driver.character.locomotionMode
    }
    animation.refresh(tick.delta, driver.controls, false, tick.evaluate)
    onAnimationClock?.(animation.clock)
    for (const event of animation.getUpMontage.takeNotifyEvents()) {
      if (event.notifyEventType === 'Begin') notifyAlsAnimNotifyStateSetLocomotionActionBegin(character, event)
      else notifyAlsAnimNotifyStateSetLocomotionActionEnd(character, event)
    }

  }, ALS_FRAME_PRIORITY.Animation)

  return <>
    <RigidBody ref={body} type="kinematicPosition" colliders={false} lockRotations canSleep={false}>
      <CapsuleCollider collisionGroups={collisionGroups} ref={standing} args={[ALS_STANDING_CAPSULE_HALF_HEIGHT - ALS_CAPSULE_RADIUS, ALS_CAPSULE_RADIUS]} friction={0} />
      <CapsuleCollider collisionGroups={collisionGroups} ref={crouching} args={[ALS_CROUCHING_CAPSULE_HALF_HEIGHT - ALS_CAPSULE_RADIUS, ALS_CAPSULE_RADIUS]}
        position={[0, ALS_CROUCHING_CAPSULE_HALF_HEIGHT - ALS_STANDING_CAPSULE_HALF_HEIGHT, 0]} friction={0} />
    </RigidBody>
    <group ref={root} visible={false}>
      <group rotation-y={ALS_MESH_COMPONENT_YAW_RADIANS}>{renderCharacter ? renderCharacter(scene) : <primitive object={scene} dispose={null} />}</group>
        {renderOverlayObject ? renderOverlayObject(scene) : <RifleOverlayObject characterScene={scene} isVisible={isRifleVisible} />}
        {!renderOverlayObject && <PistolOverlayObject characterScene={scene} isVisible={isPistolVisible} />}
    </group>
  </>
}
