//! Pure domain types, DTOs and disk-format logic for rpx.
//!
//! This crate contains no filesystem, environment or process IO: persistence
//! and environment adapters live in the `rpx-storage` crate.

pub mod certs;
pub mod config;
pub mod config_resolve;
pub mod hosts;
pub mod machine_config;
pub mod registry;
pub mod resolver;
pub mod state;
