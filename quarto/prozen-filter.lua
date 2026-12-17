-- Prozen Quarto Lua Filter
-- 1. Tracks <!-- prozen:region-start file="..." region="..." --> comments and
--    propagates data-prozen-file / data-prozen-region onto Header blocks cleanly.
-- 2. Emits a lightweight JSON sidecar (sections + equation IDs) if metadata
--    key `prozen-sidecar-path` (single-doc) or `prozen-sidecar-dir` (multi-page project)
--    is provided by the Prozen CLI.

local sidecar_path = nil
local sidecar_dir = nil
local stage_root = nil
local first_region_file = nil
local sections = {}
local equations = {}

local function json_escape(s)
  return s
    :gsub("\\", "\\\\")
    :gsub('"', '\\"')
    :gsub("\n", "\\n")
    :gsub("\r", "\\r")
    :gsub("\t", "\\t")
end

local function encode_sidecar()
  if pandoc and pandoc.json and pandoc.json.encode then
    return pandoc.json.encode({
      sections = sections,
      equations = equations,
    })
  end

  local sec_parts = {}
  for _, s in ipairs(sections) do
    local fields = {
      '"id":"' .. json_escape(s.id or "") .. '"',
      '"title":"' .. json_escape(s.title or "") .. '"',
      '"level":' .. tostring(s.level or 1),
    }
    if s.file then
      table.insert(fields, '"file":"' .. json_escape(s.file) .. '"')
    end
    if s.region then
      table.insert(fields, '"region":"' .. json_escape(s.region) .. '"')
    end
    table.insert(sec_parts, "{" .. table.concat(fields, ",") .. "}")
  end

  local eq_parts = {}
  for _, e in ipairs(equations) do
    table.insert(eq_parts, '{"id":"' .. json_escape(e.id or "") .. '"}')
  end

  return '{"sections":[' .. table.concat(sec_parts, ",") .. '],"equations":[' .. table.concat(eq_parts, ",") .. "]}"
end

local function parse_region_start(html)
  local file = html:match('prozen:region%-start.-file="([^"]+)"')
  local region = html:match('prozen:region%-start.-region="([^"]+)"')
  if file and region then
    return file, region
  end
  return nil, nil
end

local function is_region_end(html)
  return html:match("prozen:region%-end") ~= nil
end

local function normalize_slashes(p)
  return (p:gsub("\\", "/"))
end

local function resolve_project_sidecar_path()
  if not sidecar_dir or sidecar_dir == "" then
    return nil
  end
  local rel = nil
  if PANDOC_STATE and PANDOC_STATE.input_files and PANDOC_STATE.input_files[1] then
    local inp = normalize_slashes(PANDOC_STATE.input_files[1])
    if stage_root and stage_root ~= "" then
      local root = normalize_slashes(stage_root):gsub("/+$", "") .. "/"
      if inp:sub(1, #root) == root then
        rel = inp:sub(#root + 1)
      end
    end
    if not rel then
      rel = inp:gsub("^%./", "")
    end
  end
  if (not rel or rel == "") and first_region_file then
    rel = normalize_slashes(first_region_file)
  end
  if not rel or rel == "" then
    return nil
  end
  local safe = rel:gsub("^/+", ""):gsub("[/:\\]", "__")
  local dir = normalize_slashes(sidecar_dir):gsub("/+$", "")
  return dir .. "/" .. safe .. ".json"
end

local function walk_blocks(blocks, state)
  for i, blk in ipairs(blocks) do
    if blk.t == "RawBlock" and blk.format == "html" then
      local f, r = parse_region_start(blk.text)
      if f and r then
        state.file = f
        state.region = r
        if not first_region_file then
          first_region_file = f
        end
      elseif is_region_end(blk.text) then
        state.file = nil
        state.region = nil
      end
    elseif blk.t == "Header" then
      if state.file and state.region then
        blk.attributes["data-prozen-file"] = state.file
        blk.attributes["data-prozen-region"] = state.region
      end
      if blk.identifier and blk.identifier ~= "" then
        table.insert(sections, {
          id = blk.identifier,
          title = pandoc.utils.stringify(blk.content),
          level = blk.level,
          file = state.file,
          region = state.region,
        })
      end
    elseif blk.t == "Div" then
      if blk.identifier and blk.identifier:match("^eq%-") then
        table.insert(equations, { id = blk.identifier })
      end
      walk_blocks(blk.content, state)
    end
  end
  return blocks
end

return {
  {
    Meta = function(meta)
      if meta["prozen-sidecar-path"] then
        sidecar_path = pandoc.utils.stringify(meta["prozen-sidecar-path"])
      end
      if meta["prozen-sidecar-dir"] then
        sidecar_dir = pandoc.utils.stringify(meta["prozen-sidecar-dir"])
      end
      if meta["prozen-stage-root"] then
        stage_root = pandoc.utils.stringify(meta["prozen-stage-root"])
      end
    end,
    Pandoc = function(doc)
      walk_blocks(doc.blocks, { file = nil, region = nil })
      local out_path = sidecar_path
      if (not out_path or out_path == "") and sidecar_dir and sidecar_dir ~= "" then
        out_path = resolve_project_sidecar_path()
      end
      if out_path and out_path ~= "" then
        local f = io.open(out_path, "w")
        if f then
          f:write(encode_sidecar())
          f:close()
        end
      end
      return doc
    end,
  },
}
