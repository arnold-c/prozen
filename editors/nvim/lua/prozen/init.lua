-- Prozen Neovim plugin: keystroke-level live prose preview for Quarto (.qmd)
-- Zero external dependencies — uses built-in vim.uv TCP + RFC-6455 WebSocket.

local M = {}

local uv = vim.uv or vim.loop
local bit = require("bit")

local config = {
  bin = "prozen",
  debounce_ms = 50,
  cursor_debounce_ms = 150,
  scroll_sync = true,
  auto_attach = true,
}

local state = {
  port = nil,
  root_file = nil,
  tcp = nil,
  ws_ready = false,
  handshake_buf = "",
  pending_queue = {},
  job_id = nil,
  text_timer = nil,
  cursor_timer = nil,
  augroup = nil,
}

local function canonical(path)
  if not path or path == "" then
    return nil
  end
  local abs = vim.fn.fnamemodify(path, ":p")
  return uv.fs_realpath(abs) or abs
end

local function sessions_file_path()
  local override = vim.env.PROZEN_SESSIONS_FILE
  if override and override ~= "" then
    return override
  end
  local runtime_dir = vim.env.XDG_RUNTIME_DIR
  if runtime_dir and runtime_dir ~= "" and vim.fn.isdirectory(runtime_dir) == 1 then
    return runtime_dir .. "/prozen/sessions.json"
  end
  local cache_home = vim.env.XDG_CACHE_HOME
  if not cache_home or cache_home == "" then
    cache_home = vim.fn.expand("~/.cache")
  end
  return cache_home .. "/prozen/sessions.json"
end

local function discover_session(buf_path)
  local target = canonical(buf_path)
  if not target then
    return nil
  end
  local sf = sessions_file_path()
  local f = io.open(sf, "r")
  if not f then
    return nil
  end
  local raw = f:read("*a")
  f:close()

  local ok, data = pcall(vim.json.decode, raw)
  if not ok or type(data) ~= "table" or type(data.sessions) ~= "table" then
    return nil
  end

  -- Exact watchedFiles / rootFile match first
  for _, entry in pairs(data.sessions) do
    if entry.rootFile == target then
      return entry
    end
    if type(entry.watchedFiles) == "table" then
      for _, wf in ipairs(entry.watchedFiles) do
        if wf == target then
          return entry
        end
      end
    end
  end

  -- Fallback to docDir/projectDir prefix match
  for _, entry in pairs(data.sessions) do
    if entry.docDir and target:sub(1, #entry.docDir + 1) == (entry.docDir .. "/") then
      return entry
    end
  end

  return nil
end

local function encode_ws_frame(opcode, payload)
  local len = #payload
  local header = { string.char(bit.bor(0x80, opcode)) } -- FIN + opcode

  if len < 126 then
    table.insert(header, string.char(bit.bor(0x80, len)))
  elseif len < 65536 then
    table.insert(header, string.char(bit.bor(0x80, 126)))
    table.insert(header, string.char(bit.rshift(len, 8), bit.band(len, 0xff)))
  else
    table.insert(header, string.char(bit.bor(0x80, 127)))
    table.insert(header, string.char(0, 0, 0, 0))
    table.insert(
      header,
      string.char(
        bit.band(bit.rshift(len, 24), 0xff),
        bit.band(bit.rshift(len, 16), 0xff),
        bit.band(bit.rshift(len, 8), 0xff),
        bit.band(len, 0xff)
      )
    )
  end

  local m0 = math.random(0, 255)
  local m1 = math.random(0, 255)
  local m2 = math.random(0, 255)
  local m3 = math.random(0, 255)
  local mask = { m0, m1, m2, m3 }
  table.insert(header, string.char(m0, m1, m2, m3))

  local masked = {}
  for i = 1, len do
    local b = string.byte(payload, i)
    local mk = mask[((i - 1) % 4) + 1]
    masked[i] = string.char(bit.bxor(b, mk))
  end

  return table.concat(header) .. table.concat(masked)
end

local function encode_ws_text_frame(payload)
  return encode_ws_frame(0x01, payload)
end

local function disconnect_ws()
  state.ws_ready = false
  state.handshake_buf = ""
  state.pending_queue = {}
  if state.tcp then
    pcall(function()
      state.tcp:read_stop()
      if not state.tcp:is_closing() then
        state.tcp:close()
      end
    end)
    state.tcp = nil
  end
  state.port = nil
end

local function send_ws_json(tbl)
  local encoded = vim.json.encode(tbl)
  if state.ws_ready and state.tcp and not state.tcp:is_closing() then
    state.tcp:write(encode_ws_text_frame(encoded))
  else
    table.insert(state.pending_queue, encoded)
    if #state.pending_queue > 8 then
      table.remove(state.pending_queue, 1)
    end
  end
end

local function connect_ws(port)
  if state.port == port and state.tcp and not state.tcp:is_closing() then
    return
  end
  disconnect_ws()

  local tcp = uv.new_tcp()
  state.tcp = tcp
  state.port = port
  state.ws_ready = false
  state.handshake_buf = ""

  local hello_payload = vim.json.encode({
    type = "hello",
    role = "editor",
    editor = "nvim",
  })

  tcp:connect("127.0.0.1", port, function(err)
    if err then
      vim.schedule(disconnect_ws)
      return
    end

    -- RFC 6455 §4.1 requires a 16-byte base64-encoded Sec-WebSocket-Key (24 chars ending with ==)
    local req = table.concat({
      "GET /__prozen/ws HTTP/1.1",
      "Host: 127.0.0.1:" .. tostring(port),
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      "",
      "",
    }, "\r\n")
    tcp:write(req)

    tcp:read_start(function(read_err, chunk)
      if read_err or not chunk then
        vim.schedule(disconnect_ws)
        return
      end
      if not state.ws_ready then
        state.handshake_buf = state.handshake_buf .. chunk
        if state.handshake_buf:find("\r\n\r\n", 1, true) then
          if state.handshake_buf:match("^HTTP/1%.1 101") then
            state.ws_ready = true
            state.handshake_buf = ""
            tcp:write(encode_ws_text_frame(hello_payload))
            for _, queued in ipairs(state.pending_queue) do
              tcp:write(encode_ws_text_frame(queued))
            end
            state.pending_queue = {}
          else
            vim.schedule(disconnect_ws)
          end
        end
      else
        -- Reply to server Ping (opcode 0x9) with Pong (opcode 0xA)
        local b0 = string.byte(chunk, 1)
        if b0 and bit.band(b0, 0x0f) == 0x09 then
          tcp:write(encode_ws_frame(0x0a, ""))
        end
      end
    end)
  end)
end

local function ensure_connected_for_buf(bufnr)
  local path = vim.api.nvim_buf_get_name(bufnr)
  if not path or path == "" then
    return false
  end
  local session = discover_session(path)
  if not session or not session.port then
    return false
  end
  state.root_file = session.rootFile
  connect_ws(session.port)
  return true
end

local function send_current_buffer(bufnr)
  if not vim.api.nvim_buf_is_valid(bufnr) then
    return
  end
  local path = vim.api.nvim_buf_get_name(bufnr)
  if not path or path == "" then
    return
  end
  if not ensure_connected_for_buf(bufnr) then
    return
  end
  local lines = vim.api.nvim_buf_get_lines(bufnr, 0, -1, false)
  local cursor = vim.api.nvim_win_get_cursor(0)
  send_ws_json({
    type = "buffer_update",
    file = canonical(path),
    content = table.concat(lines, "\n"),
    cursorLine = cursor[1],
  })
end

local function send_current_cursor(bufnr)
  if not config.scroll_sync or not vim.api.nvim_buf_is_valid(bufnr) then
    return
  end
  local path = vim.api.nvim_buf_get_name(bufnr)
  if not path or path == "" then
    return
  end
  if not state.ws_ready then
    return
  end
  local cursor = vim.api.nvim_win_get_cursor(0)
  send_ws_json({
    type = "cursor_move",
    file = canonical(path),
    line = cursor[1],
  })
end

local function stop_timer(timer)
  if timer then
    pcall(function()
      timer:stop()
      timer:close()
    end)
  end
end

local function schedule_buffer_update(bufnr)
  stop_timer(state.text_timer)
  local t = uv.new_timer()
  state.text_timer = t
  t:start(config.debounce_ms, 0, function()
    stop_timer(t)
    if state.text_timer == t then
      state.text_timer = nil
    end
    vim.schedule(function()
      send_current_buffer(bufnr)
    end)
  end)
end

local function schedule_cursor_update(bufnr)
  if not config.scroll_sync then
    return
  end
  stop_timer(state.cursor_timer)
  local t = uv.new_timer()
  state.cursor_timer = t
  t:start(config.cursor_debounce_ms, 0, function()
    stop_timer(t)
    if state.cursor_timer == t then
      state.cursor_timer = nil
    end
    vim.schedule(function()
      send_current_cursor(bufnr)
    end)
  end)
end

function M.start(target_qmd)
  if not state.augroup then
    M.setup()
  end

  local target = target_qmd
  if not target or target == "" then
    target = vim.api.nvim_buf_get_name(0)
  end
  if not target or target == "" then
    vim.notify("[prozen] No .qmd file specified or open", vim.log.levels.ERROR)
    return
  end

  local existing = discover_session(target)
  if existing and existing.port then
    connect_ws(existing.port)
    vim.notify("[prozen] Attached to existing server on port " .. tostring(existing.port), vim.log.levels.INFO)
    return
  end

  if state.job_id then
    vim.fn.jobstop(state.job_id)
    state.job_id = nil
  end

  local abs_target = canonical(target)
  vim.notify("[prozen] Starting preview for " .. vim.fn.fnamemodify(abs_target, ":t") .. "...", vim.log.levels.INFO)

  state.job_id = vim.fn.jobstart({ config.bin, abs_target }, {
    on_stdout = function(_, data)
      for _, line in ipairs(data or {}) do
        if line:find("Live preview ready at", 1, true) then
          vim.schedule(function()
            ensure_connected_for_buf(vim.api.nvim_get_current_buf())
            vim.notify(line, vim.log.levels.INFO)
          end)
        end
      end
    end,
    on_stderr = function(_, data)
      for _, line in ipairs(data or {}) do
        if line ~= "" and line:find("Fatal:", 1, true) then
          vim.schedule(function()
            vim.notify(line, vim.log.levels.ERROR)
          end)
        end
      end
    end,
    on_exit = function()
      state.job_id = nil
      vim.schedule(disconnect_ws)
    end,
  })
end

function M.sync()
  if not ensure_connected_for_buf(vim.api.nvim_get_current_buf()) then
    vim.notify("[prozen] No active preview server found for this buffer", vim.log.levels.WARN)
    return
  end
  send_ws_json({ type = "resync_request" })
  vim.notify("[prozen] Triggered background Pass-1 preview re-sync", vim.log.levels.INFO)
end

function M.render()
  if not ensure_connected_for_buf(vim.api.nvim_get_current_buf()) then
    vim.notify("[prozen] No active preview server found for this buffer", vim.log.levels.WARN)
    return
  end
  send_ws_json({ type = "render_request" })
  vim.notify("[prozen] Triggered background full Quarto render", vim.log.levels.INFO)
end

function M.toggle_scroll_sync()
  config.scroll_sync = not config.scroll_sync
  vim.notify("[prozen] Scroll sync: " .. (config.scroll_sync and "ON" or "OFF"), vim.log.levels.INFO)
end

function M.stop()
  disconnect_ws()
  if state.job_id then
    vim.fn.jobstop(state.job_id)
    state.job_id = nil
    vim.notify("[prozen] Stopped preview server", vim.log.levels.INFO)
  else
    vim.notify("[prozen] Disconnected from preview server", vim.log.levels.INFO)
  end
end

function M.status()
  local buf_path = canonical(vim.api.nvim_buf_get_name(0))
  local session = buf_path and discover_session(buf_path) or nil
  local lines = {
    "[prozen] status:",
    "  ws_ready: " .. tostring(state.ws_ready),
    "  port: " .. tostring(state.port),
    "  autocmds: " .. tostring(state.augroup ~= nil),
    "  scroll_sync: " .. tostring(config.scroll_sync),
    "  buffer: " .. tostring(buf_path),
    "  discovered_session: " .. (session and ("port " .. tostring(session.port)) or "none"),
  }
  vim.notify(table.concat(lines, "\n"), vim.log.levels.INFO)
end

function M.setup(opts)
  config = vim.tbl_deep_extend("force", config, opts or {})

  if state.augroup then
    pcall(vim.api.nvim_del_augroup_by_id, state.augroup)
  end

  state.augroup = vim.api.nvim_create_augroup("ProzenLivePreview", { clear = true })

  vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI", "TextChangedP" }, {
    group = state.augroup,
    pattern = { "*.qmd", "*.md" },
    callback = function(ev)
      schedule_buffer_update(ev.buf)
    end,
  })

  vim.api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI" }, {
    group = state.augroup,
    pattern = { "*.qmd", "*.md" },
    callback = function(ev)
      schedule_cursor_update(ev.buf)
    end,
  })

  if config.auto_attach then
    vim.api.nvim_create_autocmd("BufEnter", {
      group = state.augroup,
      pattern = { "*.qmd", "*.md" },
      callback = function(ev)
        ensure_connected_for_buf(ev.buf)
      end,
    })
    -- Also attach immediately to the already-open buffer (important when lazy-loaded on `ft`)
    ensure_connected_for_buf(vim.api.nvim_get_current_buf())
  end

  vim.api.nvim_create_autocmd("VimLeavePre", {
    group = state.augroup,
    callback = function()
      M.stop()
    end,
  })
end

return M
