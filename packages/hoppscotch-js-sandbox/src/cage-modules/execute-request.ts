import { defineCageModule, defineSandboxFn } from "faraday-cage/modules"
import type { HoppExecuteRequestHook } from "~/types"

type AsyncScriptExecutionHook = () => Promise<void>

export type CustomExecuteRequestModuleConfig = {
  executeRequestImpl?: HoppExecuteRequestHook
}

/**
 * Cage module that exposes `hopp.executeRequest(nameOrId)` to pre-request
 * scripts for cross-request execution (see hoppscotch/hoppscotch#5861).
 *
 * The heavy lifting (looking up the target request, running its own
 * pre-request script, sending it over the real interceptor path, detecting
 * circular dependencies, propagating failures) lives in the host-supplied
 * `executeRequestImpl` hook. This module is only responsible for:
 *
 *  - bridging the host promise back into a QuickJS promise (faraday-cage's
 *    `defineSandboxFn` marshals a returned native Promise into a VM promise
 *    automatically, so user scripts can `await hopp.executeRequest(...)`),
 *  - keeping the cage alive while a cross-request is in flight, mirroring
 *    the keepAlive pattern used by the fetch module so the VM is not torn
 *    down before the awaited dependency resolves.
 *
 * The function is installed on `globalThis.executeRequest`; the pre-request
 * bootstrap code assigns it to `hopp.executeRequest` (guarded by
 * `typeof executeRequest !== "undefined"`), so it stays scoped to contexts
 * where this module is included (i.e. only the pre-request path).
 */
export const customExecuteRequestModule = (
  config: CustomExecuteRequestModuleConfig = {}
) =>
  defineCageModule((ctx) => {
    // No hook -> nothing to expose. We still register an empty keepAlive so
    // the module is a no-op rather than a hard failure when included without
    // a hook.
    if (!config.executeRequestImpl) return

    const executeRequestImpl = config.executeRequestImpl

    // Track pending cross-request operations so the cage stays alive until
    // every `hopp.executeRequest(...)` the script awaited has settled.
    const pendingOperations: Promise<unknown>[] = []
    let resolveKeepAlive: (() => void) | null = null

    const keepAlivePromise = new Promise<void>((resolve) => {
      resolveKeepAlive = resolve
    })
    ctx.keepAlivePromises.push(keepAlivePromise)

    const trackAsyncOperation = <T>(promise: Promise<T>): Promise<T> => {
      pendingOperations.push(promise)
      return promise.finally(() => {
        const index = pendingOperations.indexOf(promise)
        if (index > -1) {
          pendingOperations.splice(index, 1)
        }
      })
    }

    const executeRequestFn = defineSandboxFn(
      ctx,
      "executeRequest",
      (name: unknown) => {
        const target = typeof name === "string" ? name : String(name ?? "")
        // Track the host promise so keepAlive waits for it. The returned
        // promise is auto-marshalled by faraday-cage into a VM promise that
        // user scripts can `await`; rejections surface as rejected VM
        // promises (failures propagate and stop the calling script).
        return trackAsyncOperation(executeRequestImpl(target))
      }
    )

    ctx.vm.setProp(ctx.vm.global, "executeRequest", executeRequestFn)

    // Poll pending operations until they all settle, then release keepAlive.
    // Mirrors the fetch module's strategy (grace rounds accommodate VM job
    // scheduling between host promise resolutions).
    const asyncHook: AsyncScriptExecutionHook = async () => {
      let emptyRounds = 0
      const maxEmptyRounds = 5

      while (emptyRounds < maxEmptyRounds) {
        if (pendingOperations.length > 0) {
          emptyRounds = 0
          await Promise.allSettled(pendingOperations)
          await new Promise((r) => setTimeout(r, 10))
        } else {
          emptyRounds++
          await new Promise((r) => setTimeout(r, 10))
        }
      }
      resolveKeepAlive?.()
    }
    ctx.afterScriptExecutionHooks.push(asyncHook as () => void)
  })
