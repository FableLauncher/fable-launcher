// Copyright 2026 Wisp Studios
// SPDX-License-Identifier: Apache-2.0

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq)]
struct AdapterDescriptor {
    name: String,
    vendor_id: u32,
    device_id: u32,
    dedicated_video_memory_bytes: u64,
    dedicated_system_memory_bytes: u64,
    shared_system_memory_bytes: u64,
    adapter_luid: String,
    is_software: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum GpuAdapterKind {
    IntegratedLike,
    DedicatedLike,
    Software,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GpuAdapterInfo {
    pub(crate) name: String,
    pub(crate) vendor_id: u32,
    pub(crate) device_id: u32,
    pub(crate) dedicated_video_memory_bytes: u64,
    pub(crate) dedicated_system_memory_bytes: u64,
    pub(crate) shared_system_memory_bytes: u64,
    pub(crate) adapter_luid: String,
    pub(crate) kind: GpuAdapterKind,
}

fn collect_adapter_inventory(
    descriptors: impl IntoIterator<Item = Result<AdapterDescriptor, String>>,
) -> Result<Vec<GpuAdapterInfo>, String> {
    descriptors
        .into_iter()
        .map(|descriptor| {
            let descriptor = descriptor?;
            let kind = if descriptor.is_software {
                GpuAdapterKind::Software
            } else if descriptor.dedicated_video_memory_bytes > 0 {
                GpuAdapterKind::DedicatedLike
            } else if descriptor.dedicated_system_memory_bytes > 0
                || descriptor.shared_system_memory_bytes > 0
            {
                GpuAdapterKind::IntegratedLike
            } else {
                GpuAdapterKind::Unknown
            };

            Ok(GpuAdapterInfo {
                name: descriptor.name,
                vendor_id: descriptor.vendor_id,
                device_id: descriptor.device_id,
                dedicated_video_memory_bytes: descriptor.dedicated_video_memory_bytes,
                dedicated_system_memory_bytes: descriptor.dedicated_system_memory_bytes,
                shared_system_memory_bytes: descriptor.shared_system_memory_bytes,
                adapter_luid: descriptor.adapter_luid,
                kind,
            })
        })
        .collect()
}

#[cfg(windows)]
fn enumerate_adapter_descriptors() -> Result<Vec<AdapterDescriptor>, String> {
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND,
    };

    let factory = unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }
        .map_err(|error| format!("Unable to create the DXGI adapter factory: {error}"))?;
    let mut descriptors = Vec::new();
    let mut index = 0;

    loop {
        let adapter = match unsafe { factory.EnumAdapters1(index) } {
            Ok(adapter) => adapter,
            Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
            Err(error) => return Err(format!("Unable to enumerate DXGI adapter {index}: {error}")),
        };
        let description = unsafe { adapter.GetDesc1() }
            .map_err(|error| format!("Unable to read DXGI adapter {index}: {error}"))?;
        let name = String::from_utf16_lossy(&description.Description)
            .trim_end_matches('\0')
            .to_string();

        descriptors.push(AdapterDescriptor {
            name,
            vendor_id: description.VendorId,
            device_id: description.DeviceId,
            dedicated_video_memory_bytes: description.DedicatedVideoMemory as u64,
            dedicated_system_memory_bytes: description.DedicatedSystemMemory as u64,
            shared_system_memory_bytes: description.SharedSystemMemory as u64,
            adapter_luid: format!(
                "{:08X}{:08X}",
                description.AdapterLuid.HighPart as u32, description.AdapterLuid.LowPart
            ),
            is_software: description.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0,
        });
        index += 1;
    }

    Ok(descriptors)
}

#[cfg(not(windows))]
fn enumerate_adapter_descriptors() -> Result<Vec<AdapterDescriptor>, String> {
    Err("DXGI GPU enumeration is only available on Windows.".to_string())
}

pub(crate) fn enumerate_gpu_adapters() -> Result<Vec<GpuAdapterInfo>, String> {
    collect_adapter_inventory(enumerate_adapter_descriptors()?.into_iter().map(Ok))
}

#[cfg(test)]
mod tests {
    use super::{collect_adapter_inventory, AdapterDescriptor, GpuAdapterKind};

    fn adapter(
        name: &str,
        vendor_id: u32,
        dedicated_video_memory_bytes: u64,
        shared_system_memory_bytes: u64,
        is_software: bool,
    ) -> AdapterDescriptor {
        AdapterDescriptor {
            name: name.to_string(),
            vendor_id,
            device_id: 0x1234,
            dedicated_video_memory_bytes,
            dedicated_system_memory_bytes: 0,
            shared_system_memory_bytes,
            adapter_luid: format!("luid-{vendor_id:04x}"),
            is_software,
        }
    }

    #[test]
    fn adapter_inventory_classifies_memory_layouts_without_vendor_assumptions() {
        let inventory = collect_adapter_inventory([
            Ok(adapter(
                "Integrated Graphics",
                0x1111,
                0,
                8_000_000_000,
                false,
            )),
            Ok(adapter(
                "Dedicated Graphics",
                0x2222,
                4_000_000_000,
                8_000_000_000,
                false,
            )),
            Ok(adapter("Software Rasterizer", 0x3333, 0, 0, true)),
            Ok(adapter("Unknown Adapter", 0x4444, 0, 0, false)),
        ])
        .unwrap();

        assert_eq!(inventory.len(), 4);
        assert_eq!(inventory[0].kind, GpuAdapterKind::IntegratedLike);
        assert_eq!(inventory[1].kind, GpuAdapterKind::DedicatedLike);
        assert_eq!(inventory[2].kind, GpuAdapterKind::Software);
        assert_eq!(inventory[3].kind, GpuAdapterKind::Unknown);
        assert_eq!(inventory[1].name, "Dedicated Graphics");
        assert_eq!(inventory[1].vendor_id, 0x2222);
        assert_eq!(inventory[1].device_id, 0x1234);
        assert_eq!(inventory[1].dedicated_video_memory_bytes, 4_000_000_000);
        assert_eq!(inventory[1].adapter_luid, "luid-2222");
    }

    #[test]
    fn empty_adapter_inventory_is_a_successful_empty_result() {
        assert!(collect_adapter_inventory([]).unwrap().is_empty());
    }

    #[test]
    fn adapter_enumeration_errors_are_returned_without_partial_results() {
        let result = collect_adapter_inventory([
            Ok(adapter("First Adapter", 0x1111, 0, 1_000_000, false)),
            Err("DXGI adapter description unavailable".to_string()),
        ]);

        assert_eq!(result.unwrap_err(), "DXGI adapter description unavailable");
    }

    #[test]
    fn adapter_inventory_serializes_stable_hardware_fields() {
        let inventory = collect_adapter_inventory([Ok(adapter(
            "Integrated Graphics",
            0x1111,
            0,
            8_000_000_000,
            false,
        ))])
        .unwrap();
        let serialized = serde_json::to_value(&inventory).unwrap();

        assert_eq!(serialized[0]["adapterLuid"], "luid-1111");
        assert_eq!(serialized[0]["vendorId"], 0x1111);
        assert_eq!(serialized[0]["kind"], "integratedLike");
        assert_eq!(serialized[0]["sharedSystemMemoryBytes"], 8_000_000_000u64);
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires a Windows DXGI host"]
    fn dxgi_enumerates_adapters_on_the_host() {
        let adapters = super::enumerate_gpu_adapters().unwrap();
        assert!(!adapters.is_empty());
    }
}
