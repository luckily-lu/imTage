use anyhow::{Context, Result};
use std::cmp::Reverse;
use windows::Win32::Graphics::{
    Direct3D::D3D_FEATURE_LEVEL_11_0,
    Direct3D12::{
        D3D12_FEATURE_ARCHITECTURE, D3D12_FEATURE_DATA_ARCHITECTURE, D3D12CreateDevice,
        ID3D12Device,
    },
    Dxgi::{CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND, IDXGIFactory1},
};

const AMD: u32 = 0x1002;
const NVIDIA: u32 = 0x10de;

struct Adapter {
    index: i32,
    vendor: u32,
    discrete: bool,
    memory: usize,
    name: String,
}

fn adapters() -> Result<Vec<Adapter>> {
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }.context("打开 DXGI 失败")?;
    let mut result = Vec::new();
    for index in 0.. {
        // DirectML's device ID uses this enumeration order.
        let adapter = match unsafe { factory.EnumAdapters1(index) } {
            Ok(adapter) => adapter,
            Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
            Err(error) => return Err(error).context("枚举 GPU 失败"),
        };
        let desc = unsafe { adapter.GetDesc1() }.context("读取 GPU 信息失败")?;
        if !matches!(desc.VendorId, AMD | NVIDIA)
            || desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0
        {
            continue;
        }
        let mut device: Option<ID3D12Device> = None;
        if unsafe { D3D12CreateDevice(&adapter, D3D_FEATURE_LEVEL_11_0, &mut device) }.is_err() {
            continue;
        }
        let mut architecture = D3D12_FEATURE_DATA_ARCHITECTURE::default();
        let discrete = device.is_some_and(|device| {
            let queried = unsafe {
                device.CheckFeatureSupport(
                    D3D12_FEATURE_ARCHITECTURE,
                    std::ptr::from_mut(&mut architecture).cast(),
                    std::mem::size_of_val(&architecture) as u32,
                )
            };
            queried.is_ok() && !architecture.UMA.as_bool()
        });
        let end = desc
            .Description
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(desc.Description.len());
        result.push(Adapter {
            index: index as i32,
            vendor: desc.VendorId,
            discrete,
            memory: desc.DedicatedVideoMemory,
            name: String::from_utf16_lossy(&desc.Description[..end]),
        });
    }
    Ok(result)
}

fn recommended_adapter(devices: &[Adapter]) -> Option<&Adapter> {
    let mut discrete = devices.iter().filter(|a| a.discrete);
    let first = discrete.next()?;
    discrete.all(|a| a.vendor == first.vendor).then_some(first)
}

pub fn recommend_backend() -> Result<()> {
    if let Some(first) = recommended_adapter(&adapters()?) {
        println!(
            "{}",
            if first.vendor == AMD {
                "directml"
            } else {
                "cuda"
            }
        );
        println!("{}", first.name);
    }
    Ok(())
}

fn preferred_adapter(devices: &[Adapter], vendor: Option<u32>) -> Option<&Adapter> {
    devices
        .iter()
        .filter(|a| vendor.is_none_or(|vendor| a.vendor == vendor))
        .max_by_key(|a| (a.discrete, a.memory, Reverse(a.index)))
}

pub(super) fn select_adapter(backend: super::Backend) -> Result<i32> {
    let (vendor, name) = match backend {
        super::Backend::NvidiaDirectMl => (Some(NVIDIA), "NVIDIA"),
        super::Backend::DirectMl => (Some(AMD), "AMD"),
        super::Backend::AutoDirectMl => (None, "AMD 或 NVIDIA"),
        super::Backend::Cuda => anyhow::bail!("CUDA uses its own adapter selection"),
    };
    let devices = adapters()?;
    let adapter = preferred_adapter(&devices, vendor)
        .with_context(|| format!("未找到支持 Direct3D 12 的 {name} GPU"))?;
    eprintln!(
        "imtage-worker: DirectML adapter #{}: {}, dedicated memory {} MiB",
        adapter.index,
        adapter.name,
        adapter.memory / (1024 * 1024)
    );
    Ok(adapter.index)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recommendation_uses_the_discrete_vendor() {
        let device = |vendor, discrete| Adapter {
            index: 0,
            vendor,
            discrete,
            memory: 0,
            name: String::new(),
        };
        for (vendor, integrated) in [(AMD, NVIDIA), (NVIDIA, AMD)] {
            let devices = [device(integrated, false), device(vendor, true)];
            assert_eq!(recommended_adapter(&devices).unwrap().vendor, vendor);
        }
        assert!(recommended_adapter(&[device(AMD, true), device(NVIDIA, true)]).is_none());
        assert!(recommended_adapter(&[device(AMD, false)]).is_none());
    }

    #[test]
    fn directml_auto_prefers_discrete_then_memory_across_vendors() {
        let device = |index, vendor, discrete, memory| Adapter {
            index,
            vendor,
            discrete,
            memory,
            name: String::new(),
        };
        let amd_integrated = device(0, AMD, false, 32);
        assert_eq!(
            preferred_adapter(std::slice::from_ref(&amd_integrated), None)
                .unwrap()
                .index,
            0
        );
        let devices = [
            amd_integrated,
            device(1, NVIDIA, true, 8),
            device(2, AMD, true, 12),
            device(3, NVIDIA, true, 12),
        ];
        assert_eq!(preferred_adapter(&devices[..2], None).unwrap().index, 1);
        assert_eq!(preferred_adapter(&devices, None).unwrap().index, 2);
        assert_eq!(preferred_adapter(&devices, Some(NVIDIA)).unwrap().index, 3);
        assert!(preferred_adapter(&[], None).is_none());
    }
}
