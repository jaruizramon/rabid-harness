# Changelog

## [Unreleased]

### Fixed

- Auto-shake no longer elides reads of `xd://` device contracts (the `scene3d` prompt, mounted tool docs); they are reference material like `skill://` reads, and replacing one with an artifact pointer mid-task leaves the agent without the contract it is following
