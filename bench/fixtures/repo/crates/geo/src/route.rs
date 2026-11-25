//! Delivery route planning: nearest-neighbour construction followed by 2-opt improvement.

use crate::haversine::{distance_km, Coordinate};
use std::fmt;

/// A planned route: the visiting order (indices into the stops) and its length.
#[derive(Debug, Clone, PartialEq)]
pub struct Route {
    pub order: Vec<usize>,
    pub length_km: f64,
}

/// Why a route could not be planned.
#[derive(Debug, PartialEq)]
pub enum RouteError {
    NoStops,
    TooManyStops { max: usize, got: usize },
}

impl fmt::Display for RouteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RouteError::NoStops => write!(f, "no stops to route"),
            RouteError::TooManyStops { max, got } => write!(f, "too many stops: {got} > {max}"),
        }
    }
}

impl std::error::Error for RouteError {}

pub const MAX_STOPS: usize = 500;

/// Precomputed symmetric distance matrix.
pub struct DistanceMatrix {
    n: usize,
    cells: Vec<f64>,
}

impl DistanceMatrix {
    pub fn new(stops: &[Coordinate]) -> Self {
        let n = stops.len();
        let mut cells = vec![0.0; n * n];
        for i in 0..n {
            for j in (i + 1)..n {
                let d = distance_km(&stops[i], &stops[j]);
                cells[i * n + j] = d;
                cells[j * n + i] = d;
            }
        }
        DistanceMatrix { n, cells }
    }

    pub fn get(&self, i: usize, j: usize) -> f64 {
        self.cells[i * self.n + j]
    }

    pub fn len(&self) -> usize {
        self.n
    }
}

/// Total length of a closed tour starting and ending at `order[0]`.
pub fn tour_length(matrix: &DistanceMatrix, order: &[usize]) -> f64 {
    if order.len() < 2 {
        return 0.0;
    }
    let mut total = 0.0;
    for window in order.windows(2) {
        total += matrix.get(window[0], window[1]);
    }
    total + matrix.get(order[order.len() - 1], order[0])
}

/// Greedy construction: from the depot, always drive to the closest unvisited stop.
pub fn nearest_neighbour(matrix: &DistanceMatrix, depot: usize) -> Vec<usize> {
    let n = matrix.len();
    let mut visited = vec![false; n];
    let mut order = Vec::with_capacity(n);
    let mut current = depot;
    visited[current] = true;
    order.push(current);
    for _ in 1..n {
        let mut best: Option<(usize, f64)> = None;
        for candidate in 0..n {
            if visited[candidate] {
                continue;
            }
            let d = matrix.get(current, candidate);
            if best.map_or(true, |(_, bd)| d < bd) {
                best = Some((candidate, d));
            }
        }
        let (next, _) = best.expect("an unvisited stop exists");
        visited[next] = true;
        order.push(next);
        current = next;
    }
    order
}

/// 2-opt: reverse segments while that shortens the tour. Stops after `max_rounds` without improvement.
pub fn two_opt(matrix: &DistanceMatrix, order: &mut Vec<usize>, max_rounds: usize) -> f64 {
    let n = order.len();
    let mut improved = true;
    let mut rounds = 0;
    while improved && rounds < max_rounds {
        improved = false;
        rounds += 1;
        for i in 1..n.saturating_sub(1) {
            for k in (i + 1)..n {
                let a = order[i - 1];
                let b = order[i];
                let c = order[k];
                let d = order[(k + 1) % n];
                let delta = matrix.get(a, c) + matrix.get(b, d) - matrix.get(a, b) - matrix.get(c, d);
                if delta < -1e-9 {
                    order[i..=k].reverse();
                    improved = true;
                }
            }
        }
    }
    tour_length(matrix, order)
}

/// Plans a delivery route over `stops`, starting at stop 0 (the depot).
pub fn plan_route(stops: &[Coordinate]) -> Result<Route, RouteError> {
    if stops.is_empty() {
        return Err(RouteError::NoStops);
    }
    if stops.len() > MAX_STOPS {
        return Err(RouteError::TooManyStops { max: MAX_STOPS, got: stops.len() });
    }
    let matrix = DistanceMatrix::new(stops);
    let mut order = nearest_neighbour(&matrix, 0);
    let length_km = two_opt(&matrix, &mut order, 50);
    Ok(Route { order, length_km })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_stop_has_zero_length() {
        let route = plan_route(&[Coordinate::new(52.52, 13.405).unwrap()]).unwrap();
        assert_eq!(route.length_km, 0.0);
    }

    #[test]
    fn empty_is_an_error() {
        assert_eq!(plan_route(&[]), Err(RouteError::NoStops));
    }
}
