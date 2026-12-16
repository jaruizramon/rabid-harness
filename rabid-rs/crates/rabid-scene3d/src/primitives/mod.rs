//! Ports of the three.js r160 geometry generators the emitter uses.
//!
//! The emitter loads three.js 0.160.0 (scene3d.ts ~4545). Each function here
//! reproduces the vertex order, normals, uvs and index order of the matching
//! three.js class for the parameters the emitter passes, so a mesh built here
//! is the mesh the HTML page draws.

mod box_plane;
mod cylinder;
mod earcut;
mod extrude;
mod lathe;
mod path;
mod polyhedron;
mod sphere;
mod torus;

pub use box_plane::{box_geometry, plane_geometry};
pub use cylinder::{cone_geometry, cylinder_geometry};
pub use extrude::extrude_polygon;
pub use lathe::{capsule_geometry, lathe_geometry};
pub use polyhedron::icosahedron_geometry;
pub use sphere::sphere_geometry;
pub use torus::torus_geometry;
