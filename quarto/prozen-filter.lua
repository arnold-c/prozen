-- Prozen Quarto Lua Filter
-- 1. Tracks <!-- prozen:region-start file="..." region="..." --> comments and
--    propagates data-prozen-file / data-prozen-region onto Header blocks cleanly.
-- 2. Emits a lightweight JSON sidecar (sections + equation IDs) if metadata
--    key `prozen-sidecar-path` is provided by the Prozen CLI.

local sidecar_path = nil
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

local function walk_blocks(blocks, state)
  for i, blk in ipairs(blocks) do
    if blk.t == "RawBlock" and blk.format == "html" then
      local f, r = parse_region_start(blk.text)
      if f and r then
        state.file = f
        state.region = r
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
    end,
    Pandoc = function(doc)
      walk_blocks(doc.blocks, { file = nil, region = nil })
      if sidecar_path and sidecar_path ~= "" then
        local f = io.open(sidecar_path, "w")
        if f then
          f:write(encode_sidecar())
          f:close()
        end
      end
      return doc
    end,
  },
}
