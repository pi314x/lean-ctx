//! Parses coordinates from the formats couriers send us: decimal ("52.52, 13.405"),
//! degrees-minutes-seconds ("52°31'12\"N 13°24'18\"E") and geo URIs ("geo:52.52,13.405").

use crate::haversine::{Coordinate, CoordinateError};

#[derive(Debug, PartialEq)]
pub enum ParseError {
    Empty,
    BadNumber(String),
    BadHemisphere(char),
    Range(CoordinateError),
    Unrecognised(String),
}

impl From<CoordinateError> for ParseError {
    fn from(e: CoordinateError) -> Self {
        ParseError::Range(e)
    }
}

/// Tries every supported format in turn.
pub fn parse_coordinate(input: &str) -> Result<Coordinate, ParseError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(ParseError::Empty);
    }
    if let Some(rest) = trimmed.strip_prefix("geo:") {
        let without_params = rest.split(';').next().unwrap_or(rest);
        return parse_decimal_pair(without_params);
    }
    if trimmed.contains('°') {
        return parse_dms_pair(trimmed);
    }
    parse_decimal_pair(trimmed)
}

fn parse_number(text: &str) -> Result<f64, ParseError> {
    text.trim().parse::<f64>().map_err(|_| ParseError::BadNumber(text.trim().to_string()))
}

/// "52.52, 13.405" or "52.52 13.405".
pub fn parse_decimal_pair(text: &str) -> Result<Coordinate, ParseError> {
    let parts: Vec<&str> = if text.contains(',') { text.split(',').collect() } else { text.split_whitespace().collect() };
    if parts.len() != 2 {
        return Err(ParseError::Unrecognised(text.to_string()));
    }
    let lat = parse_number(parts[0])?;
    let lon = parse_number(parts[1])?;
    Ok(Coordinate::new(lat, lon)?)
}

/// One DMS component such as 52°31'12"N, returned as signed decimal degrees.
pub fn parse_dms(text: &str) -> Result<f64, ParseError> {
    let text = text.trim();
    let hemisphere = text.chars().last().ok_or(ParseError::Empty)?;
    let sign = match hemisphere {
        'N' | 'E' => 1.0,
        'S' | 'W' => -1.0,
        other => return Err(ParseError::BadHemisphere(other)),
    };
    let body = &text[..text.len() - hemisphere.len_utf8()];
    let mut degrees = 0.0;
    let mut minutes = 0.0;
    let mut seconds = 0.0;
    let mut current = String::new();
    for ch in body.chars() {
        match ch {
            '°' => {
                degrees = parse_number(&current)?;
                current.clear();
            }
            '\'' | '′' => {
                minutes = parse_number(&current)?;
                current.clear();
            }
            '"' | '″' => {
                seconds = parse_number(&current)?;
                current.clear();
            }
            c => current.push(c),
        }
    }
    Ok(sign * (degrees + minutes / 60.0 + seconds / 3600.0))
}

fn parse_dms_pair(text: &str) -> Result<Coordinate, ParseError> {
    let split_at = text.find(|c| c == 'N' || c == 'S').ok_or_else(|| ParseError::Unrecognised(text.to_string()))?;
    let (lat_text, lon_text) = text.split_at(split_at + 1);
    let lat = parse_dms(lat_text)?;
    let lon = parse_dms(lon_text.trim_start_matches([',', ' ']))?;
    Ok(Coordinate::new(lat, lon)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_geo_uri() {
        let c = parse_coordinate("geo:52.52,13.405;u=35").unwrap();
        assert!((c.lat() - 52.52).abs() < 1e-9);
    }

    #[test]
    fn parses_dms() {
        let c = parse_coordinate("52°31'12\"N 13°24'18\"E").unwrap();
        assert!((c.lon() - 13.405).abs() < 1e-3);
    }
}
