if vim.g.loaded_prozen then
  return
end
vim.g.loaded_prozen = 1

local prozen = require("prozen")

vim.api.nvim_create_user_command("ProzenStart", function(opts)
  prozen.start(opts.args)
end, {
  nargs = "?",
  complete = "file",
  desc = "Start or attach to a Prozen Quarto live preview server",
})

vim.api.nvim_create_user_command("ProzenSync", function()
  prozen.sync()
end, {
  desc = "Trigger a background Pass-1 Quarto preview re-sync",
})

vim.api.nvim_create_user_command("ProzenRender", function()
  prozen.render()
end, {
  desc = "Trigger a background full Quarto render (writes final output HTML)",
})

vim.api.nvim_create_user_command("ProzenScrollSync", function()
  prozen.toggle_scroll_sync()
end, {
  desc = "Toggle cursor-following scroll sync in Prozen preview",
})

vim.api.nvim_create_user_command("ProzenStop", function()
  prozen.stop()
end, {
  desc = "Stop the attached Prozen live preview server",
})

vim.api.nvim_create_user_command("ProzenStatus", function()
  prozen.status()
end, {
  desc = "Show Prozen WebSocket connection and autocmd status",
})
