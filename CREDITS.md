# Credits

## Upstream

This repository is a **heavily modified fork of the OMP harness** (oh-my-pi / `omp`), originally
authored by Stencil Labs (Can Bölük and contributors), under the MIT license. That upstream
copyright notice is reproduced here and is the only place it survives in this repository. The original project supplied the architecture this repository is built
on: the agent loop, the provider abstraction, the differential-rendering terminal UI, the tool
protocol, and the Rust text/VCS primitives.

Substantial portions have since been rewritten, renamed, and extended here. Package names, the
CLI, configuration paths, the internal URL scheme, the tool surface and the model policy layer no
longer match upstream, and this fork is not affiliated with or endorsed by the upstream authors.

## Third-party components

- Rust crates are pinned in `Cargo.lock`; vendored crates live under `crates/vendor/` with their
  own licenses.
- `THIRD-PARTY-NOTICES.txt` lists bundled third-party material.
- Model and provider metadata is assembled from the providers' own published specs.

## License

MIT — see [LICENSE](./LICENSE).
