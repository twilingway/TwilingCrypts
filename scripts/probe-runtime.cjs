// Compatibility entry point for the current read-only market/render checks.
process.argv[2] ||= '/opt/twilingcrypts-bot/current';
process.argv[3] ||= '/etc/twilingcrypts-bot/bot.env';
process.argv[4] ||= '/root/twilingcrypts-verification';
require('./verify-market-views.cjs');
