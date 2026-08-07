import {
  defineCageModule,
  defineSandboxFunctionRaw,
} from "faraday-cage/modules"
import type { HoppExecuteRequestHook } from "~/types"
import { marshalValue as sharedMarshalValue } from "./utils/vm-marshal"

type AsyncScriptExecutionHook = () => Promise<void>

export type ExecuteRequestModuleConfig = {
  executeRequestHook?: HoppExecuteRequestHook
}

/**
 * Cage module backing `hopp.executeRequest()` in pre-request scripts.
 *
 * Bridges the script-visible function to the host-provided
 * `executeRequestHook`, which resolves and executes the target request
 * through the app's regular request pipeline. The hook returns a promise;
 * this module wraps the result in a VM-native promise so scripts can (and
 * must) `await` the dependency request's completion.
 *
 * Keep-alive handling mirrors `customFetchModule`: while a cross-request
 * execution is in flight, the sandbox context is kept alive (and keeps
 * pumping pending jobs) so the calling script's continuation only runs once
 * the dependency's response has actually arrived.
 */
export const executeRequestModule = (config: ExecuteRequestModuleConfig = {}) =>
  defineCageModule((ctx) => {
    // Track pending async operations
    const pendingOperations: Promise<unknown>[] = []
    let resolveKeepAlive: (() => void) | null = null

    // Create keepAlive promise BEFORE registering hook
    const keepAlivePromise = new Promise<void>((resolve) => {
      resolveKeepAlive = resolve
    })

    ctx.keepAlivePromises.push(keepAlivePromise)

    // Register async hook to wait for all in-flight cross-request executions
    // NOTE: faraday-cage's afterScriptExecutionHooks types are (() => void) but runtime supports async
    const asyncHook: AsyncScriptExecutionHook = async () => {
      // Poll until all operations are complete with grace period
      let emptyRounds = 0
      const maxEmptyRounds = 5

      while (emptyRounds < maxEmptyRounds) {
        if (pendingOperations.length > 0) {
          emptyRounds = 0
          await Promise.allSettled(pendingOperations)
          await new Promise((r) => setTimeout(r, 10))
        } else {
          emptyRounds++
          // Grace period: wait for VM to process jobs
          await new Promise((r) => setTimeout(r, 10))
        }
      }
      resolveKeepAlive?.()
    }
    ctx.afterScriptExecutionHooks.push(asyncHook as () => void)

    // Track async operations
    const trackAsyncOperation = <T>(promise: Promise<T>): Promise<T> => {
      pendingOperations.push(promise)
      return promise.finally(() => {
        const index = pendingOperations.indexOf(promise)
        if (index > -1) {
          pendingOperations.splice(index, 1)
        }
      })
    }

    const executeRequestFn = defineSandboxFunctionRaw(
      ctx,
      "__hoppExecuteRequest",
      (...args) => {
        const requestNameOrID =
          args.length > 0 ? String(ctx.vm.dump(args[0])) : ""

        const promiseHandle = ctx.scope.manage(
          ctx.vm.newPromise((resolve, reject) => {
            if (!config.executeRequestHook) {
              reject(
                ctx.scope.manage(
                  ctx.vm.newError({
                    name: "Error",
                    message:
                      "hopp.executeRequest() is not supported in this environment",
                  })
                )
              )
              return
            }

            const executionPromise = trackAsyncOperation(
              config.executeRequestHook(requestNameOrID)
            )

            executionPromise
              .then((response) => {
                resolve(sharedMarshalValue(ctx, response))
              })
              .catch((error) => {
                reject(
                  ctx.scope.manage(
                    ctx.vm.newError({
                      name: "ExecuteRequestError",
                      message:
                        error instanceof Error ? error.message : String(error),
                    })
                  )
                )
              })
          })
        )

        return promiseHandle.handle
      }
    )

    // Expose to the sandbox global scope; the pre-request bootstrap wires
    // this up as `hopp.executeRequest()`
    ctx.vm.setProp(ctx.vm.global, "__hoppExecuteRequest", executeRequestFn)
  })
