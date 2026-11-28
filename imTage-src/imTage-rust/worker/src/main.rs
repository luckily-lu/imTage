mod preprocess;
mod tags;

use anyhow::{Context, Result, bail, ensure};
use ort::{ep::CUDA, logging::LogLevel, session::Session, value::Tensor};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};

struct Args {
    model_root: PathBuf,
    runtime: PathBuf,
    image: Option<PathBuf>,
    profile: Option<PathBuf>,
    skip_data_hash: bool,
}

fn arguments() -> Result<Args> {
    let mut args = env::args_os().skip(1);
    let (mut model_root, mut runtime, mut image, mut profile) = (None, None, None, None);
    let mut serve = false;
    let mut skip_data_hash = false;
    while let Some(key) = args.next() {
        let slot = match key.to_str() {
            Some("--model-root") => &mut model_root,
            Some("--runtime-dir") => &mut runtime,
            Some("--image") => &mut image,
            Some("--profile-prefix") => &mut profile,
            Some("--serve") => {
                ensure!(!serve, "duplicate argument --serve");
                serve = true;
                continue;
            }
            Some("--skip-data-hash") => {
                skip_data_hash = true;
                continue;
            }
            _ => bail!("unknown argument {}", key.to_string_lossy()),
        };
        ensure!(
            slot.is_none(),
            "duplicate argument {}",
            key.to_string_lossy()
        );
        *slot = Some(PathBuf::from(
            args.next().context("missing argument value")?,
        ));
    }
    ensure!(
        serve != image.is_some(),
        "specify either --image or --serve"
    );
    ensure!(
        !serve || profile.is_none(),
        "--profile-prefix requires --image"
    );
    Ok(Args {
        model_root: model_root.context("missing --model-root")?,
        runtime: runtime.context("missing --runtime-dir")?,
        image,
        profile,
        skip_data_hash,
    })
}

#[cfg(windows)]
fn configure_dll_search(runtime: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::LibraryLoader::{
        AddDllDirectory, LOAD_LIBRARY_SEARCH_APPLICATION_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
        LOAD_LIBRARY_SEARCH_USER_DIRS, SetDefaultDllDirectories,
    };
    let dir: Vec<u16> = runtime.as_os_str().encode_wide().chain(Some(0)).collect();
    // This worker owns the process. Its private runtime is registered before ORT
    // loads providers and cuDNN resolves its own delay-loaded dependencies.
    unsafe {
        if SetDefaultDllDirectories(
            LOAD_LIBRARY_SEARCH_SYSTEM32
                | LOAD_LIBRARY_SEARCH_USER_DIRS
                | LOAD_LIBRARY_SEARCH_APPLICATION_DIR,
        ) == 0
            || AddDllDirectory(dir.as_ptr()).is_null()
        {
            return Err(io::Error::last_os_error().into());
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn configure_dll_search(_: &Path) -> Result<()> {
    bail!("the imTage inference worker requires Windows")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output<'a> {
    model: &'static str,
    provider: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    cuda_kernel_events: Option<usize>,
    tags: Vec<tags::Tag<'a>>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum BatchItem<'a> {
    Ok(Output<'a>),
    Err { error: String },
}

#[derive(Serialize)]
struct BatchOutput<'a> {
    results: Vec<BatchItem<'a>>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Request {
    Batch {
        images: Vec<PathBuf>,
        #[serde(default, rename = "selectedOnly")]
        selected_only: bool,
    },
    Single {
        image: PathBuf,
    },
}

#[derive(Serialize)]
struct ErrorResponse {
    error: String,
}

fn open_session(args: &Args) -> Result<Session> {
    let runtime = fs::canonicalize(&args.runtime).context("runtime directory unavailable")?;
    configure_dll_search(&runtime)?;
    let env = ort::init_from(runtime.join("onnxruntime.dll"))?
        .with_name("imtage-worker")
        .with_telemetry(false)
        .build()?;
    let mut options = Session::builder(&env)?
        .with_execution_providers([CUDA::default().build().error_on_failure()])
        .map_err(ort::Error::<()>::from)?
        .with_log_level(LogLevel::Error)
        .map_err(ort::Error::<()>::from)?
        .with_intra_threads(2)
        .map_err(ort::Error::<()>::from)?
        .with_inter_threads(1)
        .map_err(ort::Error::<()>::from)?;
    if let Some(prefix) = &args.profile {
        options = options
            .with_profiling(prefix)
            .map_err(ort::Error::<()>::from)?;
    }
    let session = options.commit_from_file(args.model_root.join("model.onnx"))?;
    ensure!(
        session.inputs().len() == 1 && session.outputs().len() == 1,
        "model_shape_mismatch"
    );
    Ok(session)
}

fn infer<'a>(
    session: &mut Session,
    vocab: &'a tags::Vocabulary,
    input: Vec<f32>,
) -> Result<Output<'a>> {
    let side = preprocess::SIDE;
    let image = Tensor::from_array(([1, 3, side, side], input))?;
    let output = session.run(ort::inputs![image])?;
    let (shape, logits) = output[0].try_extract_tensor::<f32>()?;
    ensure!(**shape == [1, tags::COUNT as i64], "model_shape_mismatch");
    Ok(Output {
        model: "cl",
        provider: "CUDAExecutionProvider",
        cuda_kernel_events: None,
        tags: tags::select(vocab, logits)?,
    })
}

fn infer_batch<'a>(
    session: &mut Session,
    vocab: &'a tags::Vocabulary,
    paths: &[PathBuf],
    selected_only: bool,
) -> Result<BatchOutput<'a>> {
    let side = preprocess::SIDE;
    let per_img = 3 * side * side;
    if paths.is_empty() {
        return Ok(BatchOutput {
            results: Vec::new(),
        });
    }

    let decoded: Vec<Result<Vec<f32>>> = if paths.len() == 1 {
        vec![preprocess::tensor(&paths[0])]
    } else {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(paths.len())
            .min(6)
            .max(1);
        let next = std::sync::atomic::AtomicUsize::new(0);
        let mut slots: Vec<Option<Result<Vec<f32>>>> =
            (0..paths.len()).map(|_| None).collect();
        let slot_mutexes: Vec<std::sync::Mutex<Option<Result<Vec<f32>>>>> = slots
            .drain(..)
            .map(std::sync::Mutex::new)
            .collect();
        std::thread::scope(|s| {
            for _ in 0..threads {
                s.spawn(|| loop {
                    let idx = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    if idx >= paths.len() {
                        break;
                    }
                    let res = preprocess::tensor(&paths[idx]);
                    if let Ok(mut g) = slot_mutexes[idx].lock() {
                        *g = Some(res);
                    }
                });
            }
        });
        slot_mutexes
            .into_iter()
            .map(|m| m.into_inner().unwrap().unwrap())
            .collect()
    };

    let mut valid_indices = Vec::with_capacity(paths.len());
    for (i, item) in decoded.iter().enumerate() {
        if item.is_ok() {
            valid_indices.push(i);
        }
    }

    let mut slot_tags: Vec<Option<Result<Vec<tags::Tag<'a>>>>> =
        (0..paths.len()).map(|_| None).collect();

    if !valid_indices.is_empty() {
        let b = valid_indices.len();
        let mut flat = Vec::with_capacity(b * per_img);
        for &idx in &valid_indices {
            if let Ok(ref v) = decoded[idx] {
                flat.extend_from_slice(v);
            }
        }
        drop(decoded);

        let tensor = Tensor::from_array(([b, 3, side, side], flat))?;
        let output = session.run(ort::inputs![tensor])?;
        let (shape, logits) = output[0].try_extract_tensor::<f32>()?;
        ensure!(
            **shape == [b as i64, tags::COUNT as i64],
            "model_shape_mismatch"
        );
        for (slot, &orig_idx) in valid_indices.iter().enumerate() {
            let slice = &logits[slot * tags::COUNT..(slot + 1) * tags::COUNT];
            slot_tags[orig_idx] = Some(tags::select_filtered(vocab, slice, selected_only));
        }
        let results = slot_tags
            .into_iter()
            .map(|opt| match opt {
                Some(Ok(tags)) => BatchItem::Ok(Output {
                    model: "cl",
                    provider: "CUDAExecutionProvider",
                    cuda_kernel_events: None,
                    tags,
                }),
                Some(Err(e)) => BatchItem::Err {
                    error: format!("{e:#}"),
                },
                None => BatchItem::Err {
                    error: "preprocess_failed".into(),
                },
            })
            .collect();
        return Ok(BatchOutput { results });
    }

    let results = decoded
        .into_iter()
        .map(|r| match r {
            Ok(_) => unreachable!(),
            Err(e) => BatchItem::Err {
                error: format!("{e:#}"),
            },
        })
        .collect();
    Ok(BatchOutput { results })
}

fn write_response(stdout: &mut impl Write, response: &impl Serialize) -> Result<()> {
    serde_json::to_writer(&mut *stdout, response)?;
    writeln!(stdout)?;
    stdout.flush()?;
    Ok(())
}

fn serve(session: &mut Session, vocab: &tags::Vocabulary, stdout: &mut impl Write) -> Result<()> {
    for line in io::stdin().lock().split(b'\n') {
        let req = match serde_json::from_slice::<Request>(&line?).context("invalid inference request") {
            Ok(r) => r,
            Err(error) => {
                write_response(
                    stdout,
                    &ErrorResponse {
                        error: format!("{error:#}"),
                    },
                )?;
                continue;
            }
        };
        match req {
            Request::Single { image } => {
                let res = preprocess::tensor(&image).and_then(|input| infer(session, vocab, input));
                match res {
                    Ok(output) => write_response(stdout, &output)?,
                    Err(error) => write_response(
                        stdout,
                        &ErrorResponse {
                            error: format!("{error:#}"),
                        },
                    )?,
                }
            }
            Request::Batch {
                images,
                selected_only,
            } => match infer_batch(session, vocab, &images, selected_only) {
                Ok(output) => write_response(stdout, &output)?,
                Err(error) => write_response(
                    stdout,
                    &ErrorResponse {
                        error: format!("{error:#}"),
                    },
                )?,
            },
        }
    }
    Ok(())
}

fn run() -> Result<()> {
    let args = arguments()?;
    let input = args.image.as_deref().map(preprocess::tensor).transpose()?;
    tags::verify(&args.model_root, args.skip_data_hash)?;
    let vocab = tags::Vocabulary::load(&args.model_root)?;
    let mut session = open_session(&args)?;
    let mut stdout = io::stdout().lock();
    let Some(input) = input else {
        return serve(&mut session, &vocab, &mut stdout);
    };

    let mut output = infer(&mut session, &vocab, input)?;
    if args.profile.is_some() {
        let events: Vec<serde_json::Value> =
            serde_json::from_reader(fs::File::open(session.end_profiling()?)?)?;
        let count = events
            .iter()
            .filter(|e| e["args"]["provider"] == "CUDAExecutionProvider")
            .count();
        ensure!(count > 0, "cl_cuda_execution_missing");
        output.cuda_kernel_events = Some(count);
    }
    write_response(&mut stdout, &output)
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("imtage-worker: {e:#}");
            ExitCode::FAILURE
        }
    }
}
