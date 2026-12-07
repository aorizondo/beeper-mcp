/* Beeper MCP web UI: no build step, no external resources. */

const $ = (id) => document.getElementById(id)
const state = {
  session: null,
  status: null,
  bridges: [],
  setupRequestID: null,
  linkSession: null,
  linkTimer: null,
  pairTimer: null,
}

async function api(path, options = {}) {
  const init = { credentials: "same-origin", ...options }
  if (init.body && typeof init.body !== "string") {
    init.body = JSON.stringify(init.body)
    init.headers = { "content-type": "application/json", ...(init.headers || {}) }
  }
  const response = await fetch(path, init)
  const data = await response.json().catch(() => ({}))
  if (response.status === 401) {
    showLogin()
    throw new Error("unauthorized")
  }
  if (!response.ok) throw new Error(data.error || `${response.status} ${response.statusText}`)
  return data
}

function showLogin() {
  $("app").hidden = true
  $("login").hidden = false
}

function showApp() {
  $("login").hidden = true
  $("app").hidden = false
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value
    else if (key === "html") node.innerHTML = value
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value)
    else if (value !== undefined && value !== null) node.setAttribute(key, value)
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function kv(pairs) {
  const dl = el("dl", { class: "kv" })
  for (const [key, value] of pairs) {
    dl.append(el("dt", {}, key), el("dd", {}, value === undefined || value === null || value === "" ? "—" : String(value)))
  }
  return dl
}

function qrBlock(svg) {
  return svg ? el("div", { class: "qr", html: svg }) : null
}

function jsonBlock(value) {
  return el("pre", { class: "output" }, JSON.stringify(value, null, 2))
}

async function init() {
  state.session = await api("/api/session")
  if (!state.session.authenticated) return showLogin()
  showApp()
  $("warning").hidden = !(state.session.ui && !state.session.passwordRequired)
  await Promise.all([loadStatus(), loadVerifications(), loadBbctl()])
}

async function loadStatus() {
  try {
    state.status = await api("/api/status")
    const setup = state.status.setup || {}
    const bits = []
    if (setup.error) bits.push(el("span", { class: "bad" }, `setup: ${setup.error}`))
    else {
      bits.push(el("span", { class: "pill" }, `state: ${setup.state ?? "unknown"}`))
      if (setup.matrix?.userID) bits.push(el("span", { class: "pill" }, setup.matrix.userID))
      if (setup.e2ee?.verified !== undefined) bits.push(el("span", { class: "pill" }, setup.e2ee.verified ? "device verified" : "device unverified"))
    }
    const accountList = Array.isArray(state.status.accounts) ? state.status.accounts : []
    const bridgeList = state.status.bridges?.items ?? []
    state.bridges = bridgeList
    const wrap = el("div", { class: "stack" })
    wrap.append(el("div", {}, bits))
    wrap.append(kv([
      ["Server", state.status.server?.app?.version ?? state.status.server?.server?.status ?? "unknown"],
      ["Accounts", accountList.length],
      ["Bridges", bridgeList.length],
      ["bbctl", state.status.bbctl?.available ? (state.status.bbctl.signedIn ? "signed in" : "not signed in") : "not installed"],
    ]))
    if (accountList.length) {
      const accounts = el("div", { class: "stack" })
      for (const account of accountList.slice(0, 20)) {
        accounts.append(el("div", { class: "item" },
          el("strong", {}, `${account.network ?? account.accountID}`),
          el("span", { class: "muted" }, ` — ${account.user?.fullName ?? account.user?.username ?? account.accountID} (${account.status ?? "?"})`),
        ))
      }
      wrap.append(accounts)
    }
    $("status").replaceChildren(wrap)
    fillBridgeSelects()
  } catch (error) {
    $("status").textContent = `Could not load the status: ${error.message}`
  }
}

function fillBridgeSelects() {
  for (const id of ["bridge-select", "logins-bridge"]) {
    const select = $(id)
    const previous = select.value
    select.replaceChildren(el("option", { value: "" }, "Choose a bridge…"))
    for (const bridge of state.bridges) {
      select.append(el("option", { value: bridge.id }, `${bridge.displayName ?? bridge.id} (${bridge.status ?? "?"})`))
    }
    if (previous) select.value = previous
  }
}

async function loadVerifications() {
  try {
    const data = await api("/api/setup/verifications")
    const wrap = el("div", { class: "stack" })
    if (!data.items?.length) wrap.append(el("p", { class: "muted" }, "No active verification."))
    for (const verification of data.items ?? []) wrap.append(verificationCard(verification))
    $("verifications").replaceChildren(wrap)
  } catch (error) {
    $("verifications").textContent = `Could not load verifications: ${error.message}`
  }
}

function verificationCard(verification) {
  const card = el("div", { class: "item" })
  card.append(el("h3", {}, `${verification.purpose ?? "device"} verification — ${verification.state ?? "?"}`))
  if (verification.otherDevice?.name) card.append(el("p", { class: "muted" }, `Other device: ${verification.otherDevice.name}`))
  if (verification.sas?.emojis) card.append(el("div", { class: "emoji" }, verification.sas.emojis))
  if (verification.sas?.decimals) card.append(el("div", { class: "muted" }, verification.sas.decimals))
  const qr = qrBlock(verification.qrSvg)
  if (qr) card.append(qr)
  if (verification.qr?.data && !verification.qrSvg) card.append(el("p", { class: "muted" }, "QR data available; scan it from the other device."))
  const actions = el("div", { class: "row" })
  for (const action of verification.availableActions ?? []) {
    actions.append(el("button", { class: "small", onclick: () => verificationAction(verification.id, action) }, actionLabel(action)))
  }
  card.append(actions)
  return card
}

function actionLabel(action) {
  return ({ accept: "Accept", cancel: "Cancel", "qr.confirmScanned": "QR scanned", "sas.start": "Compare emojis", "sas.confirm": "Emojis match" })[action] ?? action
}

async function verificationAction(id, action) {
  try {
    await api(`/api/setup/verifications/${encodeURIComponent(id)}/${action}`, { method: "POST", body: {} })
    await Promise.all([loadVerifications(), loadStatus()])
  } catch (error) {
    alert(`Verification failed: ${error.message}`)
  }
}

async function loadBbctl() {
  try {
    const bbctl = await api("/api/bbctl")
    const wrap = el("div")
    if (!bbctl.available) wrap.append(el("p", { class: "muted" }, "bbctl is not installed in this container."))
    else {
      wrap.append(kv([["Signed in", bbctl.signedIn ? "yes" : "no"], ["Status", bbctl.error ?? "ok"]]))
      if (bbctl.output) wrap.append(el("pre", { class: "output" }, bbctl.output))
    }
    $("bbctl").replaceChildren(wrap)
  } catch (error) {
    $("bbctl").textContent = error.message
  }
}

function renderLinkSession(session) {
  const wrap = el("div", { class: "stack" })
  wrap.append(kv([
    ["Status", session.status],
    ["Session", session.loginSessionID],
  ]))
  const step = session.currentStep
  if (step) {
    wrap.append(el("h3", {}, step.type))
    if (step.instructions) wrap.append(el("p", {}, step.instructions))
    if (step.display?.type === "qr") {
      const qr = qrBlock(session.qrSvg)
      if (qr) wrap.append(qr)
    }
    if (step.display?.type === "code" && step.display.data) wrap.append(el("p", { class: "output" }, step.display.data))
    if (step.url) {
      let safeUrl = null
      try {
        const parsed = new URL(step.url, location.origin)
        if (parsed.protocol === "http:" || parsed.protocol === "https:") safeUrl = parsed.href
      } catch {
        safeUrl = null
      }
      if (safeUrl) wrap.append(el("p", {}, el("a", { href: safeUrl, target: "_blank", rel: "noreferrer" }, "Open the sign-in page")))
    }
    if (step.fields?.length) {
      const form = el("form", { class: "stack" })
      const inputs = {}
      for (const field of step.fields) {
        const input = el("input", {
          name: field.id,
          type: field.type === "password" ? "password" : "text",
          placeholder: field.placeholder ?? field.label ?? field.id,
          value: field.initialValue ?? "",
        })
        inputs[field.id] = input
        form.append(el("label", {}, field.label ?? field.id, input))
        if (field.description) form.append(el("p", { class: "muted" }, field.description))
      }
      form.append(el("div", { class: "row" }, el("button", { type: "submit" }, "Continue")))
      form.addEventListener("submit", async (event) => {
        event.preventDefault()
        const fields = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]))
        await submitLinkStep(step, { fields })
      })
      wrap.append(form)
    }
    if (step.type === "display_and_wait") {
      wrap.append(el("p", { class: "muted" }, "Waiting for the other side…"))
    }
  }
  if (session.error) wrap.append(jsonBlock(session.error))
  $("link-session").replaceChildren(wrap)
}

async function submitLinkStep(step, extra) {
  if (!state.linkSession) return
  try {
    const data = await api(
      `/api/bridges/${encodeURIComponent(state.linkSession.bridgeID)}/sessions/${encodeURIComponent(state.linkSession.loginSessionID)}/steps/${encodeURIComponent(step.stepID)}`,
      { method: "POST", body: { type: step.type, ...extra } },
    )
    state.linkSession = data
    renderLinkSession(data)
    pollLink()
  } catch (error) {
    alert(`Step failed: ${error.message}`)
  }
}

function pollLink() {
  clearTimeout(state.linkTimer)
  const session = state.linkSession
  if (!session || !["waiting_for_cookies", "waiting_for_display"].includes(String(session.status))) return
  state.linkTimer = setTimeout(async () => {
    try {
      state.linkSession = await api(`/api/bridges/${encodeURIComponent(session.bridgeID)}/sessions/${encodeURIComponent(session.loginSessionID)}`)
      renderLinkSession(state.linkSession)
      pollLink()
    } catch {
      /* keep the last screen */
    }
  }, 3000)
}

function renderPair(job) {
  const wrap = el("div", { class: "item" })
  wrap.append(kv([["Status", job?.status ?? "unknown"], ["Bridge", job?.bridge], ["Phone", job?.phone]]))
  if (job?.code) wrap.append(el("p", {}, "Pairing code: ", el("strong", { class: "output" }, job.code)))
  if (job?.message) wrap.append(el("p", { class: "muted" }, job.message))
  $("pairing").replaceChildren(wrap)
}

function pollPair(bridge) {
  clearTimeout(state.pairTimer)
  state.pairTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/pair?bridge=${encodeURIComponent(bridge)}`)
      renderPair(data.job)
      if (data.job && !["success", "failed", "timeout"].includes(data.job.status)) pollPair(bridge)
    } catch {
      /* keep the last screen */
    }
  }, 2000)
}

function wire() {
  $("login-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    $("login-error").textContent = ""
    try {
      await api("/api/login", { method: "POST", body: { password: $("login-password").value } })
      await init()
    } catch (error) {
      $("login-error").textContent = error.message
    }
  })

  $("logout").addEventListener("click", async () => {
    await api("/api/logout", { method: "POST", body: {} }).catch(() => undefined)
    location.reload()
  })

  $("login-start-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const data = await api("/api/setup/login/start", { method: "POST", body: { email: $("login-email").value } })
      state.setupRequestID = data.setupRequestID
      $("login-code-form").hidden = false
      $("login-result").hidden = true
    } catch (error) {
      alert(`Could not start the sign-in: ${error.message}`)
    }
  })

  $("login-code-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const data = await api("/api/setup/login/code", { method: "POST", body: { setupRequestID: state.setupRequestID, code: $("login-code").value } })
      $("login-result").textContent = JSON.stringify(data.result ?? data, null, 2)
      $("login-result").hidden = false
      await Promise.all([loadStatus(), loadVerifications()])
    } catch (error) {
      alert(`Could not complete the sign-in: ${error.message}`)
    }
  })

  $("verification-start").addEventListener("click", async () => {
    try {
      await api("/api/setup/verifications", { method: "POST", body: {} })
      await loadVerifications()
    } catch (error) {
      alert(`Could not start verification: ${error.message}`)
    }
  })
  $("verifications-refresh").addEventListener("click", () => loadVerifications())

  $("recovery-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      await api("/api/setup/recovery-key", { method: "POST", body: { recoveryKey: $("recovery-key").value } })
      await Promise.all([loadStatus(), loadVerifications()])
    } catch (error) {
      alert(`Recovery key failed: ${error.message}`)
    }
  })
  $("recovery-reset").addEventListener("click", async () => {
    try {
      const data = await api("/api/setup/recovery-key/reset", { method: "POST", body: {} })
      $("recovery-new").value = data.result?.recoveryKey ?? ""
      alert("Save the new recovery key shown in the field, then confirm.")
    } catch (error) {
      alert(`Could not create a recovery key: ${error.message}`)
    }
  })
  $("recovery-confirm").addEventListener("click", async () => {
    try {
      await api("/api/setup/recovery-key/reset/confirm", { method: "POST", body: { recoveryKey: $("recovery-new").value } })
      alert("Recovery key confirmed.")
    } catch (error) {
      alert(`Could not confirm: ${error.message}`)
    }
  })

  $("bridge-select").addEventListener("change", async () => {
    const bridgeID = $("bridge-select").value
    $("flow-select").replaceChildren(el("option", { value: "" }, "Default flow"))
    if (!bridgeID) return
    try {
      const data = await api(`/api/bridges/${encodeURIComponent(bridgeID)}/flows`)
      for (const flow of data.items ?? []) {
        $("flow-select").append(el("option", { value: flow.id }, flow.name ?? flow.description ?? flow.id))
      }
    } catch (error) {
      alert(`Could not load flows: ${error.message}`)
    }
  })

  $("link-start").addEventListener("click", async () => {
    const bridgeID = $("bridge-select").value
    if (!bridgeID) return alert("Choose a bridge first.")
    try {
      state.linkSession = await api(`/api/bridges/${encodeURIComponent(bridgeID)}/sessions`, {
        method: "POST",
        body: $("flow-select").value ? { flowID: $("flow-select").value } : {},
      })
      renderLinkSession(state.linkSession)
      pollLink()
    } catch (error) {
      alert(`Could not start linking: ${error.message}`)
    }
  })

  $("pair-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    const bridge = $("pair-bridge").value.trim()
    try {
      const job = await api("/api/pair", { method: "POST", body: { bridge, phone: $("pair-phone").value.trim(), waitMs: 0 } })
      renderPair(job)
      pollPair(bridge)
    } catch (error) {
      alert(`Could not ask for the code: ${error.message}`)
    }
  })

  $("bbctl-start-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const data = await api("/api/bbctl/login/start", { method: "POST", body: { email: $("bbctl-email").value } })
      $("bbctl-output").textContent = data.output ?? ""
      $("bbctl-output").hidden = false
      $("bbctl-code-form").hidden = !data.started
    } catch (error) {
      alert(`Could not start bbctl: ${error.message}`)
    }
  })
  $("bbctl-code-form").addEventListener("submit", async (event) => {
    event.preventDefault()
    try {
      const data = await api("/api/bbctl/login/code", { method: "POST", body: { code: $("bbctl-code").value } })
      $("bbctl-output").textContent = `${data.status}\n${data.output ?? ""}`
      $("bbctl-code-form").hidden = true
      await loadBbctl()
    } catch (error) {
      alert(`bbctl failed: ${error.message}`)
    }
  })

  $("logins-load").addEventListener("click", async () => {
    const bridgeID = $("logins-bridge").value
    if (!bridgeID) return
    try {
      const data = await api(`/api/bridges/${encodeURIComponent(bridgeID)}/logins`)
      const wrap = el("div", { class: "stack" })
      if (!data.items?.length) wrap.append(el("p", { class: "muted" }, "No logins."))
      for (const login of data.items ?? []) {
        const item = el("div", { class: "item" })
        item.append(el("h3", {}, login.user?.fullName ?? login.user?.username ?? login.loginID))
        item.append(kv([["Status", login.status], ["Login", login.loginID], ["Accounts", (login.accountIDs ?? []).join(", ")]]))
        for (const scope of login.removeScopes ?? []) {
          item.append(el("button", {
            class: "small ghost",
            onclick: async () => {
              if (!confirm(`Remove this login (${scope})?`)) return
              try {
                await api(`/api/bridges/${encodeURIComponent(bridgeID)}/logins/${encodeURIComponent(login.loginID)}/remove`, { method: "POST", body: { scope } })
                await loadStatus()
                $("logins-load").click()
              } catch (error) {
                alert(`Could not remove: ${error.message}`)
              }
            },
          }, `Remove (${scope})`))
        }
        wrap.append(item)
      }
      $("logins").replaceChildren(wrap)
    } catch (error) {
      $("logins").textContent = error.message
    }
  })
}

wire()
init().catch((error) => {
  showLogin()
  $("login-error").textContent = error.message
})
