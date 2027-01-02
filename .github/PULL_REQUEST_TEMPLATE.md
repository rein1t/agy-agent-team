## Summary

- **Related issue:** <!-- Link the issue, or write N/A. -->
- **Change type:** <!-- Bug fix, feature, documentation, maintenance, etc. -->

<!-- What changed, and why? -->

## Verification

- **OS / Node.js version:**
- [ ] `npm run check`
- [ ] `python -B -m unittest discover -s scripts/tests -p "test_*.py"` (when touching `scripts/` or packaging)

<!-- Note any checks not run and why. -->

## Repository-Specific Checks

- [ ] English and Simplified Chinese content stays in sync; `npm run check:i18n` passes.
- [ ] If changed, `mcp-server/ui/liquid-glass.css` uses LF and stays within 40 KiB (40,960 bytes).
- [ ] No secrets, real credentials, or files from `.local/` or `.worktrees/` are included.
- [ ] Release version bumps are left to maintainers unless explicitly requested.
