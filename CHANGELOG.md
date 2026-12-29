# Changelog

## Unreleased

- Talk and Task now share a single web and mobile client at `/`. The former Daily and Work interface and the preview route have been removed.
- Open Library for sources, concepts and files. Settings now groups plugins, devices, reading preferences and usage.
- Rebuild the mobile web assets before syncing Capacitor. Installed web apps replace their cached shell when the updated worker activates.

## 1.5.0

### Research conversations

- Ask about a PDF by file number and physical page. For example, try “比较第 1 份第 3 页和第 2 份第 4 页的方法”. Select the file in the conversation to inspect the extracted text or download the original.
- Ask for excerpts from sections such as Methods, Results or Abstract. A heading must be identifiable. Long sections can be incomplete, and scanned pages may have no text. Check the original for figures and tables.
- Follow up on a corrected sample size without repeating the full research plan. Earlier figures remain available as history. Withdrawing a queued correction before delivery keeps it out of current decisions.
- Reuse saved notes in later conversations. Review proposed notes before accepting them. Automatic topic summaries now filter out unrelated projects in the research prompt.
- Some historical reports with conflicting sample sizes are labelled as unconfirmed during recall. Checks are limited to supported cases and leave the original answer intact.

### Limits and upgrades

- Project filtering varies by entry point. Unified search can miss project notes, and conversation recall can span projects. Separate sensitive work into different data directories.
- Completing a task does not automatically create a wiki page. Verify conclusions against the cited source.
- Back up your data directory before upgrading. Run `vic doctor` after installation to check the local setup.
- The release includes macOS and Windows packages, macOS and Linux command-line builds, an Android APK and an unsigned iOS IPA. The macOS packages are not notarized. The Windows installer has no publisher signature. iOS requires signing before installation.
