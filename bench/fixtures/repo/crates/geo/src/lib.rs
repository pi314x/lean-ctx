//! Geometry for delivery planning: distances, coordinate parsing and route optimisation.

pub mod haversine;
pub mod parser;
pub mod route;

pub use haversine::{distance_km, Coordinate};
pub use parser::parse_coordinate;
pub use route::{plan_route, Route, RouteError};
