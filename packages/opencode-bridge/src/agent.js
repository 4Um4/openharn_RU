/**
 * One DSH Agent backed by an OpenCode session.
 *
 * OpenCode owns the agent loop; this class projects its event stream into the
 * DSH session log (`turn/*`, `step/*`, `user/message`, `assistant/message`,
 * `tool/result`) and exposes the DSH `Agent` surface the Web UI drives
 * (`followup`, `steer`, `cancel`, `whenIdle`, ...).
 */
import { createScope } from "@deepseek-ai/dsh-scope"
import { agentEvents, AgentModel } from "@deepseek-ai/dsh-agent"
import { createAssistantMessage, createToolResultMessage, createUserMessage } from "@deepseek-ai/dsh-llm"
import { readFileSync } from "node:fs"
import { DurableInbox } from "./inbox.js"
import { describeOf } from "./vision.js"

const MAX_TITLE = 80

/** mediaType по расширению результата генерации (для inline-картинок). */
const IMAGE_MEDIA_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
}

function imageMediaTypeOf(path) {
  const dot = String(path).lastIndexOf(".")
  const ext = dot === -1 ? "" : String(path).slice(dot).toLowerCase()
  return IMAGE_MEDIA_TYPES[ext] ?? "image/png"
}

export class OpenCodeAgent {
  #baseCtx
  #config
  #client
  #log
  #links
  #onBound
  #dispatch
  #scope

  #turn
  #step = 0
  #ocSessionId = null
  #appliedModel = null
  #activeTurn = null
  #stepState = null
  #chain = Promise.resolve()
  #activity = Promise.resolve()
  #running = false
  #maintenance = false
  #maintenanceAbort = null
  #idleWaiters = []
  #cancelTimer = null
  #streamRevision = 0
  #status = "idle"
  #disposed = false
  #openForm = null
  /* Рабочий формат тела reply (перебор: см. #answerOpenForm) */
  #replyFormatKind = ""

  /*RU: bridge-diag 27.12.2026: след доставки сообщений/форм в файл — dsh-логгер глотает warns, без этого не видно путь ответа на вопрос*/
  #diag(event, detail) {
    try {
      const fs = process.getBuiltinModule("node:fs")
      const path = process.getBuiltinModule("node:path")
      const os = process.getBuiltinModule("node:os")
      fs.appendFileSync(
        path.join(os.homedir(), ".openharn", "bridge-debug.log"),
        `${new Date().toISOString()} [${this.id}] ${event} ${typeof detail === "string" ? detail : JSON.stringify(detail ?? "")}\n`,
      )
    } catch { /* диагностика не должна ломать работу */ }
  }

  constructor({ baseCtx, session, options, modelReader, inboxReader, config, client, log, links, onBound }) {
    this.#baseCtx = baseCtx
    this.#config = config
    this.#client = client
    this.#log = log
    this.#links = links
    this.#onBound = onBound

    this.session = session
    this.options = options
    this.dispatch = agentEvents(baseCtx, this)
    this.#dispatch = this.dispatch
    this.#scope = createScope(baseCtx, this)
    this.ctx = this.#scope.ctx
    this.model = new AgentModel(modelReader, session, options)
    this.inbox = new DurableInbox(inboxReader, session, this.dispatch)
    this.#turn = baseCtx.agents.turnBoundaryOf(session).lastTurn
  }

  get id() {
    return this.session.id
  }

  get status() {
    return this.#status
  }

  /** The OpenCode session currently mirrored by this agent, when known. */
  get opencodeSessionID() {
    return this.#ocSessionId
  }

  /** Bind an already-known OpenCode session (resume path). */
  adoptOpenCodeSession(opencodeSessionID) {
    this.#ocSessionId = opencodeSessionID
    this.#onBound?.(opencodeSessionID)
  }

  // ── DSH Agent surface ────────────────────────────────────────────────────

  followup(message) {
    this.send(message, "next-turn", true)
  }

  steer(message) {
    // OpenCode can steer mid-turn, but DSH's transcript model expects input at
    // a step boundary; Phase 1 treats steering as the next turn.
    this.send(message, "next-step", true)
  }

  send(message, target, wakeup) {
    // Пока движок ждёт ответ на вопрос (form kind="question"), сообщение
    // пользователя — это ОТВЕТ: уходит в форму, ход продолжается сам.
    // В очередь не ставим — иначе дедлок (ход открыт, inbox подмешается
    // только после закрытия хода).
    if (this.#openForm !== null) {
      this.#diag("answerOpenForm: intercept", { target, text: (message?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join(" ").slice(0, 120) })
      void this.#answerOpenForm(message).catch((error) => {
        this.#log.warn(`question answer failed for ${this.id}: ${error?.stack ?? error}`)
        this.#diag("answerOpenForm: failed", String(error?.message ?? error).slice(0, 300))
        // Ответ не прошёл — сообщение вернём в очередь, чтобы не потерять.
        this.inbox.append(target, message)
        if (wakeup) this.#wake()
      })
      return
    }
    this.inbox.append(target, message)
    if (wakeup) this.#wake()
    this.#diag("send: queued to bridge inbox", { target, openForm: this.#openForm !== null })
  }

  inject(message) {
    this.inbox.append("next-step", message)
  }

  cancel(cause, options = {}) {
    // Отмена пользователем НЕ стирает очередь: его ответ подхватится сразу
    // после прерывания (иначе пришлось бы отправлять сообщение заново).
    // Полная очистка — только при закрытии агента (disposed).
    const keepInbox = options.keepInbox === true || (cause?.kind === "user" && this.inbox.nextTurn.length > 0)
    if (!keepInbox) this.inbox.clear()
    this.#maintenanceAbort?.abort(cause)

    const active = this.#activeTurn
    if (active === null) return
    active.cancelled = true
    const opencodeID = this.#ocSessionId
    if (opencodeID !== null) {
      this.#client.interrupt(opencodeID).catch((error) => {
        this.#log.warn(`interrupt failed for ${opencodeID}: ${error}`)
      })
    }
    if (this.#cancelTimer === null) {
      this.#cancelTimer = setTimeout(() => {
        this.#cancelTimer = null
        if (this.#activeTurn === active) {
          this.#closeTurn({ kind: "aborted", reason: cancelCause(cause) })
        }
      }, this.#config.cancelTimeoutMs ?? 10_000)
      this.#cancelTimer.unref?.()
    }
  }

  whenIdle() {
    if (!this.#running && !this.#maintenance) return Promise.resolve()
    return new Promise((resolve) => this.#idleWaiters.push(resolve))
  }

  runMaintenance(task) {
    if (this.#running || this.#maintenance) {
      throw new Error(`agent "${this.id}" already has active work`)
    }
    this.#maintenance = true
    const abort = new AbortController()
    this.#maintenanceAbort = abort
    return (async () => {
      try {
        return await task(abort.signal)
      } finally {
        this.#maintenance = false
        this.#maintenanceAbort = null
        this.#maybeIdle()
        if (!this.#disposed && this.inbox.nextTurn.length > 0) this.#wake()
      }
    })()
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /** Dispose the agent: stop the turn, drop the scope, and release queues. */
  async dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.cancel({ kind: "disposed" })
    try {
      await this.whenIdle()
    } finally {
      if (this.#cancelTimer !== null) {
        clearTimeout(this.#cancelTimer)
        this.#cancelTimer = null
      }
      await this.#scope.dispose().catch((error) => {
        this.#log.warn(`agent scope dispose failed for ${this.id}: ${error}`)
      })
      this.#resolveIdle()
    }
  }

  // ── OpenCode event ingestion ─────────────────────────────────────────────

  /** Serialize one OpenCode event into this agent's session log. */
  handleEvent(event) {
    this.#chain = this.#chain
      .then(() => this.#ingest(event))
      .catch((error) => {
        this.#log.warn(`event projection failed for ${this.id}: ${error?.stack ?? error}`)
      })
    return this.#chain
  }

  async #ingest(event) {
    if (this.#disposed) return
    if (this.#ocSessionId === null) return
    if (typeof event?.data?.sessionID === "string" && event.data.sessionID !== this.#ocSessionId) {
      return
    }

    // OpenCode 1.19+ renamed its transitions (session.next.*) and replaced
    // the execution lifecycle with session.idle / session.error; normalize
    // both generations onto the shape the projection expects.
    const type = normalizeEventType(event?.type)
    const data = this.#adaptEventData(type, event?.data ?? {})

    if (type === "permission.asked" || type === "permission.v2.asked") {
      await this.#onPermissionAsked(data)
      return
    }

    // Вопрос движка (инструмент question): движок ставит ход на паузу и ждёт
    // ответ через форму. Показываем вопрос в чате и ждём сообщение пользователя —
    // send() перехватит его и ответит формой (см. #answerOpenForm).
    if (type === "form.created") {
      this.#diag("form.created", { formID: event?.data?.form?.id, kind: event?.data?.form?.metadata?.kind, sessionID: event?.data?.form?.sessionID, fields: (event?.data?.form?.fields ?? []).map((f) => ({ key: f?.key, type: f?.type })) })
      this.#onFormCreated(event?.data)
      return
    }
    if (type === "form.replied" || type === "form.cancelled") {
      this.#diag(type, { id: event?.data?.id })
      if (this.#openForm !== null && event?.data?.id === this.#openForm.formID) this.#openForm = null
      return
    }

    // Фоновый процесс движка завершился. При живом ходе результат придёт
    // штатно; при ЗАКРЫТОМ ходе событие раньше глоталось строкой ниже —
    // агент не узнавал о завершении фоновых задач. Теперь будим followup'ом
    // с выжимкой вывода (RU 26.12.2026: фоновое будит агента).
    if (type === "session.shell.ended" || type === "shell.exited") {
      this.#onShellEnded(data)
      return
    }

    if (this.#activeTurn === null) return

    switch (type) {
      case "session.step.started":
        this.#startStep(data)
        return
      case "session.text.delta":
        this.#appendDelta("text", data)
        return
      case "session.reasoning.delta":
        this.#appendDelta("reasoning", data)
        return
      case "session.text.ended":
        if (this.#stepState !== null && typeof data.text === "string") {
          this.#stepState.texts.set(data.ordinal ?? 0, data.text)
        }
        return
      case "session.reasoning.ended":
        if (this.#stepState !== null && typeof data.text === "string") {
          this.#stepState.reasoning.set(data.ordinal ?? 0, data.text)
        }
        return
      case "session.tool.input.started":
        // OpenCode 2.x carries the tool NAME only on this event; the later
        // `session.tool.called` payload has no name field at all.
        if (this.#stepState !== null && typeof data.id === "string") {
          const name = typeof data.name === "string" && data.name.length > 0 ? data.name : "tool"
          this.#stepState.toolNames.set(data.id, name)
          const call = this.#stepState.toolCalls.get(data.id)
          if (call !== undefined && call.name === "tool") call.name = name
        }
        return
      case "session.tool.input.ended":
        if (this.#stepState !== null && typeof data.id === "string") {
          this.#stepState.rawArguments.set(data.id, data.text ?? "")
        }
        return
      case "session.tool.called":
        if (this.#stepState !== null && typeof data.id === "string") {
          this.#stepState.toolCalls.set(data.id, {
            id: data.id,
            name:
              this.#stepState.toolNames.get(data.id) ??
              data.name ??
              "tool",
            arguments:
              this.#stepState.rawArguments.get(data.id) ??
              (data.input === undefined ? "{}" : JSON.stringify(data.input)),
          })
        }
        return
      case "session.step.streamed":
        this.#settleAssistant()
        return
      case "session.tool.success":
        this.#settleAssistant()
        this.#appendToolResult(data, false)
        return
      case "session.tool.failed":
        this.#settleAssistant()
        this.#appendToolResult(data, true)
        return
      case "session.step.ended":
        this.#settleAssistant()
        this.#endStep()
        return
      case "session.step.failed":
        this.#settleAssistant()
        this.#endStep()
        this.#closeTurn({
          kind: "error",
          error: { message: failureMessage(data), code: "OPENCODE_STEP_FAILED" },
        })
        return
      case "session.idle":
        // OpenCode 1.19+: the execution finished (interrupts close the turn
        // through cancel(), so only treat an active cancelled turn as aborted).
        this.#settleAssistant()
        this.#endStep()
        if (this.#activeTurn?.cancelled) {
          this.#closeTurn({ kind: "aborted", reason: { kind: "user" } })
        } else {
          this.#closeTurn({ kind: "completed" })
        }
        return
      case "session.error":
        this.#settleAssistant()
        this.#endStep()
        this.#closeTurn({
          kind: "error",
          error: { message: humanizeFailure(failureMessage(data)), code: "OPENCODE_EXECUTION_FAILED" },
        })
        return
      case "session.execution.succeeded":
        this.#closeTurn({ kind: "completed" })
        return
      case "session.execution.failed":
        this.#closeTurn({
          kind: "error",
          error: { message: failureMessage(data), code: "OPENCODE_EXECUTION_FAILED" },
        })
        return
      case "session.execution.interrupted":
        this.#closeTurn({
          kind: "aborted",
          reason: { kind: data.reason === "user" ? "user" : "disposed" },
        })
        return
      default:
        return
    }
  }

  /**
   * Adapt one event's payload onto the pre-1.19 field names the projection
   * logic reads (callID/tool -> id/name, string content -> text parts).
   */
  #adaptEventData(type, data) {
    switch (type) {
      case "session.tool.called": {
        const adapted = { ...data }
        if (adapted.callID !== undefined) {
          adapted.id = adapted.callID
          delete adapted.callID
        }
        if (adapted.tool !== undefined) {
          adapted.name = adapted.tool
          delete adapted.tool
        }
        return adapted
      }
      case "session.tool.input.started": {
        // Old dialect names the id field callID.
        if (data.callID !== undefined) return { ...data, id: data.callID }
        return data
      }
      case "session.tool.input.ended":
        if (data.callID !== undefined) return { ...data, id: data.callID }
        return data
      case "session.tool.success":
      case "session.tool.failed": {
        const adapted = { ...data }
        if (adapted.callID !== undefined) {
          adapted.id = adapted.callID
          delete adapted.callID
        }
        if (typeof adapted.content === "string") {
          adapted.content = [{ type: "text", text: adapted.content }]
        }
        return adapted
      }
      default:
        return data
    }
  }

  async #onPermissionAsked(data) {
    const action = data.action ?? data.permission ?? "unknown"
    if (!this.#config.autoApprove) {
      this.#log.warn(
        `OpenCode asked for permission "${action}" in ${data.sessionID}; autoApprove is off`,
      )
      // Reject instead of leaving the request pending: OpenCode blocks the
      // turn until every permission is answered, so silence would stall the
      // session forever. The tool call fails with a denial the UI can show.
      try {
        await this.#client.replyPermission(data.sessionID, data.id, "reject")
        this.#log.info(`rejected OpenCode permission "${action}" in ${data.sessionID}`)
      } catch (error) {
        this.#log.warn(`failed to reject permission ${data.id}: ${error}`)
      }
      return
    }
    try {
      await this.#client.replyPermission(data.sessionID, data.id, "once")
      this.#log.info(`auto-approved OpenCode permission "${action}" in ${data.sessionID}`)
    } catch (error) {
      this.#log.warn(`failed to auto-approve permission ${data.id}: ${error}`)
    }
  }

  // ── turn driving ─────────────────────────────────────────────────────────

  /**
   * Вопрос движка (инструмент question): движок создал форму и стоит на паузе.
   * Печатаем вопрос в чат видимым сообщением ассистента — с опциями, если есть.
   * Ответ придёт как обычное сообщение пользователя (send() перехватит).
   */
  #onFormCreated(data) {
    const form = data?.form
    if (!form || form?.metadata?.kind !== "question") {
      this.#diag("form.created filtered out", { hasForm: !!form, kind: form?.metadata?.kind })
      return
    }
    if (form.sessionID !== undefined && form.sessionID !== this.#ocSessionId) {
      this.#diag("form.created foreign session", { formSession: form.sessionID, mine: this.#ocSessionId })
      return
    }
    const fields = Array.isArray(form.fields) ? form.fields : []
    if (fields.length === 0) return
    this.#openForm = { formID: form.id, sessionID: form.sessionID ?? this.#ocSessionId, fields, key: fields[0]?.key }
    // Текст вопроса — по-человечески: заголовок, пояснение, варианты.
    const lines = []
    for (const field of fields) {
      const question = field.description || field.title || ""
      if (question) lines.push(question)
      const options = Array.isArray(field.options) ? field.options : []
      if (options.length > 0) {
        lines.push(options.map((o) => "• " + (o.label ?? o.value ?? "")).join("\n"))
      }
    }
    const text = ["⏸ **Пауза — вопрос:**", ...lines, "", "_Ответь обычным сообщением — работа продолжится._"].join("\n")
    try {
      const message = createAssistantMessage({
        content: [{ type: "text", text }],
        source: { provider: this.#config.provider, model: this.#config.model },
      })
      this.session.append(
        "assistant/message",
        { turn: this.#activeTurn?.turn ?? this.#turn, step: this.#activeTurn ? this.#stepState?.step : undefined, message, stream: [] },
        { surfaceOp: "append" },
      )
    } catch (error) {
      this.#log.warn(`failed to append question view for ${this.id}: ${error}`)
    }
  }

  /** Ответ пользователя на открытый вопрос: форма + запись в историю чата. */
  async #answerOpenForm(message) {
    const open = this.#openForm
    if (open === null) return
    const text = textOf(message).trim()
    // Ответ на КАЖДОЕ поле формы (обычно одно). Значение приводится к ТИПУ
    // поля: движок валидирует тело reply схемой Form.Value (string | number |
    // boolean | string[]) и ОТКЛОНЯЕТ 400 строку для multiselect-поля —
    // поэтому тип берём из самого поля, а не шлём строку вслепую.
    const answer = {}
    for (const field of open.fields) {
      const options = Array.isArray(field.options) ? field.options : []
      const match = options.find((o) => (o.label ?? o.value) === text || o.value === text)
      const picked = match ? (match.value ?? match.label) : text
      if (field.type === "multiselect") {
        answer[field.key] = Array.isArray(picked) ? picked : [picked]
      } else if (field.type === "boolean") {
        if (typeof picked === "boolean") answer[field.key] = picked
        else if (/^(да|yes|true|1|y|on)$/i.test(picked)) answer[field.key] = true
        else if (/^(нет|no|false|0|n|off)$/i.test(picked)) answer[field.key] = false
        else answer[field.key] = picked
      } else if (field.type === "number" || field.type === "integer") {
        const num = Number(picked)
        answer[field.key] = Number.isFinite(num) && String(picked).trim() !== "" ? num : picked
      } else {
        answer[field.key] = picked
      }
    }
    this.#openForm = null
    // Форматы тела reply: документация обещает Record<string,Form.Value>, но живой
    // движок 400-ит с путём ["answer"]["answer"] — перебираем кандидатов; рабочий
    // формат запоминается (#replyFormatKind) и в следующий раз идёт первым.
    const kindFormats = [
      ["record", answer],
      ["double", { answer: { answer: text } }],
      ["plain", { answer: text }],
      ["array", { answer: [text] }],
    ]
    if (this.#replyFormatKind) {
      kindFormats.sort((a, b) => (a[0] === this.#replyFormatKind ? -1 : 0) - (b[0] === this.#replyFormatKind ? -1 : 0))
    }
    let lastError = "unknown"
    let answered = false
    for (const [kind, body] of kindFormats) {
      try {
        await this.#client.replyForm(this.#ocSessionId, open.formID, body)
        this.#replyFormatKind = kind
        answered = true
        this.#diag("replyForm: ok", { formID: open.formID, format: kind, body })
        this.#log.info(`question answered for ${this.id} (form ${open.formID}, format ${kind})`)
        break
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 300)
        this.#diag("replyForm: rejected", { formID: open.formID, format: kind, error: lastError, body })
        this.#log.warn(`question reply format ${kind} rejected for ${this.id}: ${lastError}`)
      }
    }
    if (!answered) throw new Error(`form reply rejected in all formats: ${lastError}`)
    // Ответ пользователя — в историю чата, как обычное сообщение.
    try {
      this.session.append("user/message", message, { surfaceOp: "append" })
    } catch (error) {
      this.#log.warn(`failed to append question answer for ${this.id}: ${error}`)
    }
  }

  /** Фоновый процесс завершился: при закрытом ходе будим агента выжимкой. */
  #onShellEnded(data) {
    const shell = data?.shell ?? {}
    const id = shell.id ?? data?.shellID ?? "?"
    const status = shell.status ?? data?.status ?? ""
    const output = typeof data?.output === "string" ? data.output : ""
    if (this.#activeTurn !== null) return // ход активен — результат придёт штатно
    if (this.#disposed) return
    const tail = output.trim().length > 0 ? "\n\nХвост вывода:\n" + output.trim().slice(-2000) : ""
    const text = `Фоновый процесс ${id} завершился (статус: ${status}).${tail}\n\nПродолжи работу с учётом этого результата.`
    try {
      const message = createUserMessage({ content: [{ type: "text", text }] })
      this.followup(message)
      this.#log.info(`shell wake for ${this.id}: ${id}`)
    } catch (error) {
      this.#log.warn(`shell wake failed for ${this.id}: ${error?.stack ?? error}`)
    }
  }

  #wake() {
    if (this.#disposed || this.#running || this.#maintenance) return
    if (this.inbox.nextTurn.length === 0) return
    this.#running = true
    this.#setStatus("running")
    this.#activity = this.#drive()
      .catch((error) => {
        this.#log.warn(`driver failed for ${this.id}: ${error?.stack ?? error}`)
      })
      .finally(() => {
        this.#running = false
        this.#setStatus("idle")
        this.#maybeIdle()
        if (!this.#disposed && this.inbox.nextTurn.length > 0) this.#wake()
      })
  }

  async #drive() {
    while (!this.#disposed && this.inbox.nextTurn.length > 0) {
      const messages = this.inbox.claim(this.#turn + 1)
      if (messages.length === 0) return
      await this.#runTurn(messages)
    }
  }

  async #runTurn(messages) {
    const turn = this.#turn + 1
    this.#turn = turn
    this.#step = 0
    this.session.append("turn/start", { turn })
    for (const message of messages) {
      this.session.append("user/message", message, { surfaceOp: "append" })
    }

    const done = Promise.withResolvers()
    const active = { turn, resolve: done.resolve, cancelled: false }
    this.#activeTurn = active

    try {
      // Заголовок сессии — по короткому тексту без описаний (textOf).
      // Промпт — с описаниями картинок: «глаз» (vision-модель) видит
      // изображение вместо основной модели. Промпт уходит в OpenCode текстом.
      const title = messages.map(textOf).join("\n\n").trim()
      const described = []
      for (const message of messages) {
        described.push(await describeOf(message, this.#baseCtx, this.#log, this.#config))
      }
      const text = described.join("\n\n").trim()
      const selection = this.model.current()
      const opencodeID = await this.#ensureOpenCodeSession(title, selection)
      if (this.#activeTurn !== active) return
      await this.#syncModel(opencodeID, selection)
      await this.#client.prompt(opencodeID, text)
    } catch (error) {
      if (this.#activeTurn === active) {
        this.#closeTurn({
          kind: "error",
          error: {
            message: String(error?.message ?? error),
            code: "OPENCODE_UNAVAILABLE",
          },
        })
      }
    }

    await done.promise
  }

  #closeTurn(reason) {
    const active = this.#activeTurn
    if (active === null) return
    this.#activeTurn = null
    if (this.#cancelTimer !== null) {
      clearTimeout(this.#cancelTimer)
      this.#cancelTimer = null
    }
    if (this.#stepState !== null) this.#endStep()
    try {
      this.session.append("turn/end", { turn: active.turn, reason })
    } catch (error) {
      this.#log.warn(`failed to close turn ${active.turn} for ${this.id}: ${error}`)
    }
    active.resolve()
  }

  #startStep(data) {
    const active = this.#activeTurn
    if (active === null) return
    if (this.#stepState !== null) this.#endStep()
    this.#step += 1
    const step = this.#step
    this.session.append("step/start", { turn: active.turn, step })
    this.#stepState = {
      turn: active.turn,
      step,
      assistantMessageID: data.assistantMessageID,
      texts: new Map(),
      reasoning: new Map(),
      rawArguments: new Map(),
      toolNames: new Map(),
      toolCalls: new Map(),
      results: new Set(),
      callsLogged: new Set(),
      assistantSeq: undefined,
      settled: false,
      attemptId: `${this.id}:${active.turn}:${step}`,
      streamIndex: 0,
    }
    this.#emitStream({
      type: "start",
      attemptId: this.#stepState.attemptId,
      revision: ++this.#streamRevision,
      turn: active.turn,
      step,
    })
  }

  #appendDelta(kind, data) {
    const state = this.#stepState
    if (state === null || typeof data.delta !== "string") return
    const ordinal = data.ordinal ?? 0
    const map = kind === "text" ? state.texts : state.reasoning
    map.set(ordinal, (map.get(ordinal) ?? "") + data.delta)
    this.#emitStream({
      type: "chunk",
      attemptId: state.attemptId,
      revision: ++this.#streamRevision,
      index: state.streamIndex++,
      time: Date.now(),
      chunk:
        kind === "text"
          ? { type: "text-delta", index: ordinal, text: data.delta }
          : { type: "reasoning-delta", index: ordinal, text: data.delta },
    })
  }

  #settleAssistant() {
    const state = this.#stepState
    if (state === null || state.settled) return
    const content = []
    for (const [, text] of [...state.texts].sort((a, b) => a[0] - b[0])) {
      if (text) content.push({ type: "text", text })
    }
    for (const [, reasoning] of [...state.reasoning].sort((a, b) => a[0] - b[0])) {
      if (reasoning) content.push({ type: "reasoning", text: reasoning })
    }
    for (const call of state.toolCalls.values()) {
      content.push({
        type: "tool-call",
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      })
    }
    if (content.length === 0) {
      state.settled = true
      this.#emitStream({
        type: "end",
        attemptId: state.attemptId,
        revision: ++this.#streamRevision,
        index: state.streamIndex,
        outcome: { kind: "abandoned" },
      })
      return
    }
    try {
      const message = createAssistantMessage({
        content,
        source: { provider: this.#config.provider, model: this.#config.model },
      })
      const event = this.session.append(
        "assistant/message",
        { turn: state.turn, step: state.step, message, stream: [] },
        { surfaceOp: "append" },
      )
      state.settled = true
      state.assistantSeq = event.seq
      this.#emitStream({
        type: "end",
        attemptId: state.attemptId,
        revision: ++this.#streamRevision,
        index: state.streamIndex,
        outcome: { kind: "committed", eventType: "assistant/message", seq: event.seq },
      })
    } catch (error) {
      this.#log.warn(`failed to append assistant message for ${this.id}: ${error}`)
      state.settled = true
      this.#emitStream({
        type: "end",
        attemptId: state.attemptId,
        revision: ++this.#streamRevision,
        index: state.streamIndex,
        outcome: { kind: "abandoned" },
      })
    }
  }

  #appendToolResult(data, failed) {
    const state = this.#stepState
    if (state === null || typeof data.id !== "string") return
    // The assistant message carrying the call must exist first.
    if (!state.settled) return
    if (state.results.has(data.id)) return
    // Результат без объявления вызова или без записанного assistant/message
    // отвергается читателем лога ("has no advertised tool lifecycle") — не пишем его.
    const call = state.toolCalls.get(data.id)
    if (call === undefined || state.assistantSeq === undefined) return
    state.results.add(data.id)

    const content = Array.isArray(data.content)
      ? data.content.map((part) =>
          part && part.type === "text"
            ? { type: "text", text: String(part.text ?? "") }
            : { type: "text", text: JSON.stringify(part) },
        )
      : [
          {
            type: "text",
            text:
              data.error !== undefined
                ? failureMessage(data)
                : data.metadata === undefined
                  ? ""
                  : JSON.stringify(data.metadata),
          },
        ]

    try {
      const message = createToolResultMessage({
        callId: data.id,
        content: content.length === 0 ? [{ type: "text", text: "" }] : content,
        isError: failed,
      })
      // Формат журнала требует пары: tool/call (запуск) -> tool/result (результат).
      // Нативный планировщик dsh-tools пишет ровно так (BatchSettlement.start/commit).
      const callEvent = this.session.append("tool/call", {
        turn: state.turn,
        step: state.step,
        callId: data.id,
        name: call.name,
        arguments: call.arguments,
      })
      state.callsLogged.add(data.id)
      this.session.append(
        "tool/result",
        { turn: state.turn, step: state.step, message },
        { surfaceOp: "append", sourceEventSeqs: [callEvent.seq] },
      )
      // ChatGPT-стиль: картинка из результата — отдельным image-блоком в чате.
      if (!failed) this.#maybeAppendImageMessage(data, state)
    } catch (error) {
      this.#log.warn(`failed to append tool result for ${this.id}: ${error}`)
    }
  }

  /**
   * ChatGPT-стиль inline-картинок: результат инструмента сканируется на
   * маркеры генерации («Saved image: …», «will be saved as …»); существующий
   * файл импортируется штатным хранилищем вложений (saveImage: нормализация +
   * integrity) и публикуется ОТДЕЛЬНЫМ assistant/message с image-блоком — его
   * рендерит встроенный слот чата (case image). Аддитивно: существующие
   * события не изменяются; Файловый сервис отсутствует/файла нет — тихий выход.
   * Отключается флагом inlineImages === false (конфиг моста). Не бросает.
   */
  #maybeAppendImageMessage(data, state) {
    if (this.#config.inlineImages === false) return
    if (this.#activeTurn === null) return
    const turn = state.turn
    const step = state.step
    const texts = []
    for (const part of Array.isArray(data.content) ? data.content : []) {
      if (part && part.type === "text" && typeof part.text === "string") texts.push(part.text)
    }
    const blob = texts.join("\n")
    const paths = []
    let m
    const reSaved = /Saved image:\s*([^\n]+?)(?:\s*\(|\s*$)/gm
    while ((m = reSaved.exec(blob)) !== null) paths.push(m[1].trim())
    const reBase = /will be saved as\s+([^\n]+?)\s+with the extension/gi
    while ((m = reBase.exec(blob)) !== null) {
      for (const ext of [".png", ".jpg", ".jpeg", ".webp", ".gif"]) paths.push(m[1].trim() + ext)
    }
    if (paths.length === 0) return
    void (async () => {
      try {
        const attachments = this.#baseCtx?.get?.("attachments")
        if (attachments === undefined || typeof attachments.saveImage !== "function") return
        for (const path of paths) {
          if (this.#disposed) return
          let bytes
          try {
            bytes = readFileSync(path)
          } catch {
            continue // файла нет (фоновая генерация ещё не готова) или нечитаем
          }
          let ref
          try {
            ref = await attachments.saveImage({
              data: new Uint8Array(bytes),
              mediaType: imageMediaTypeOf(path),
              name: path.split(/[\\/]/).pop(),
            })
          } catch (error) {
            this.#log.warn(`inline image save failed (${path}): ${error?.message ?? error}`)
            continue
          }
          const attachment = ref?.attachmentId !== undefined ? ref : ref?.attachment
          if (attachment?.attachmentId === undefined) {
            this.#log.warn(`inline image save returned no attachmentId (${path})`)
            continue
          }
          const message = createAssistantMessage({
            content: [{ type: "image", kind: "image", attachment }],
            source: { provider: this.#config.provider, model: this.#config.model },
          })
          this.session.append(
            "assistant/message",
            { turn, step, message, stream: [] },
            { surfaceOp: "append" },
          )
          this.#log.info(`inline image appended: ${path} -> ${String(attachment.attachmentId).slice(0, 20)}…`)
        }
      } catch (error) {
        this.#log.warn(`inline image append failed for ${this.id}: ${error?.stack ?? error}`)
      }
    })()
  }

  #endStep() {
    const state = this.#stepState
    if (state === null) return
    this.#stepState = null
    try {
      // Вызовы, объявленные в assistant/message, но не получившие результат
      // (прерывание, таймаут, ошибка шага): закрываем штатной парой
      // tool/call + abort-результат, как нативный планировщик dsh-tools
      // (BatchSettlement.skip). Без этого читатель отвергает весь лог
      // ("leaves unresolved tool call") и история снова не грузится.
      if (state.assistantSeq !== undefined) {
        for (const call of state.toolCalls.values()) {
          if (state.results.has(call.id)) continue
          let surfaceOpts
          if (!state.callsLogged.has(call.id)) {
            const callEvent = this.session.append("tool/call", {
              turn: state.turn,
              step: state.step,
              callId: call.id,
              name: call.name,
              arguments: call.arguments,
            })
            surfaceOpts = { surfaceOp: "append", sourceEventSeqs: [callEvent.seq] }
          } else {
            surfaceOpts = { surfaceOp: "append" }
          }
          const message = createToolResultMessage({
            callId: call.id,
            content: [{ type: "text", text: "Error: tool call aborted before dispatch" }],
            isError: true,
          })
          // Код ABORTED_BEFORE_DISPATCH — каноничный для прерванных до запуска
          // вызовов (см. dsh-tools); константа не экспортируется.
          this.session.append(
            "tool/result",
            {
              turn: state.turn,
              step: state.step,
              message,
              error: { name: "AbortError", code: "ABORTED_BEFORE_DISPATCH" },
            },
            surfaceOpts,
          )
        }
      }
      this.session.append("step/end", { turn: state.turn, step: state.step })
    } catch (error) {
      this.#log.warn(`failed to close step ${state.step} for ${this.id}: ${error}`)
    }
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  async #ensureOpenCodeSession(text, selection) {
    if (this.#ocSessionId !== null) return this.#ocSessionId
    const directory = this.session.header?.cwd ?? this.#config.directory
    const providerID = selection?.provider ?? this.#config.provider
    const modelID = selection?.model ?? this.#config.model
    const opencodeID = await this.#client.createSession({
      title: (text || "OpenHarn session").slice(0, MAX_TITLE),
      providerID,
      modelID,
      directory,
    })
    if (typeof opencodeID !== "string" || opencodeID.length === 0) {
      throw new Error("OpenCode did not return a session id")
    }
    this.#ocSessionId = opencodeID
    this.#appliedModel = `${providerID}/${modelID}`
    this.#onBound?.(opencodeID)
    await this.#links.set(this.id, opencodeID, directory)
    this.#log.info(`session ${this.id} -> OpenCode ${opencodeID} (${providerID}/${modelID})`)
    return opencodeID
  }

  /** Apply the DSH-selected model to the OpenCode session before a prompt. */
  async #syncModel(opencodeID, selection) {
    const providerID = selection?.provider ?? this.#config.provider
    const modelID = selection?.model ?? this.#config.model
    const route = `${providerID}/${modelID}`
    if (route === this.#appliedModel) return
    await this.#client.setSessionModel(opencodeID, providerID, modelID)
    this.#appliedModel = route
  }

  #emitStream(frame) {
    if (!this.#config.streaming) return
    try {
      this.#dispatch.emit("agent/assistant-stream", { frame })
    } catch (error) {
      this.#log.warn(`assistant stream frame failed for ${this.id}: ${error}`)
    }
  }

  #setStatus(status) {
    if (this.#status === status) return
    this.#status = status
    try {
      this.#dispatch.emit("agent/status", { status })
    } catch (error) {
      this.#log.warn(`status dispatch failed for ${this.id}: ${error}`)
    }
  }

  #maybeIdle() {
    if (this.#running || this.#maintenance) return
    this.#resolveIdle()
  }

  #resolveIdle() {
    const waiters = this.#idleWaiters
    this.#idleWaiters = []
    for (const resolve of waiters) resolve()
  }
}

/** Flatten one DSH user message into the text OpenCode receives. */
export function textOf(message) {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block?.type === "text") parts.push(block.text)
    else if (block?.type === "image") parts.push("[image attachment]")
    else if (block?.type === "file") parts.push("[file attachment]")
  }
  return parts.join("\n").trim()
}

function cancelCause(cause) {
  if (cause?.kind === "hook") return { kind: "hook", reason: String(cause.reason ?? "") }
  if (cause?.kind === "user" || cause?.kind === "parent" || cause?.kind === "disposed") {
    return { kind: cause.kind }
  }
  return { kind: "user" }
}

/** Map OpenCode 1.19+ transition names back onto the pre-1.19 shapes. */
function normalizeEventType(type) {
  if (typeof type !== "string") return type
  if (type.startsWith("session.next.")) return `session.${type.slice("session.next.".length)}`
  return type
}

function failureMessage(data) {
  const error = data?.error
  if (typeof error === "string") return error
  if (typeof error?.message === "string") return error.message
  if (typeof data?.message === "string") return data.message
  if (error !== undefined) return JSON.stringify(error).slice(0, 400)
  return "OpenCode execution failed"
}

/*RU: humanize-failure 30.12.2026: ошибки канала — по-русски и с подсказкой.
  Диагноз «empty response» (проверено 30.12): канал plusvibe (mm) периодически
  отдаёт мгновенный пустой ответ (content: [], finish: stop) — это качество
  брокера, а не поломка моста; бесплатная русификация вместо платных ретраев. */
function humanizeFailure(msg) {
  if (/remained empty/i.test(msg)) {
    return "Канал модели нестабилен: брокер вернул пустой ответ дважды (обслуживает ~61% запросов за 24 ч). Нажми «Продолжай» — обычно второй заход проходит, или выбери другой канал (mv/luna)."
  }
  return msg
}
