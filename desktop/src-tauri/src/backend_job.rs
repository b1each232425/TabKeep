use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows::{
    core::{Result, PCWSTR},
    Win32::{
        Foundation::HANDLE,
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
        },
    },
};

/// 只由桌面端持有。正常退出和进程崩溃时，Windows 都会在最后一个句柄关闭时回收后端进程树。
pub(super) struct BackendJob(OwnedHandle);

impl BackendJob {
    pub(super) fn new() -> Result<Self> {
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // 新建的匿名作业句柄不可继承，立即移交给 OwnedHandle，配置失败也会自动关闭。
        unsafe {
            let handle = CreateJobObjectW(None, PCWSTR::null())?;
            let job = Self(OwnedHandle::from_raw_handle(handle.0));
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                std::ptr::from_ref(&limits).cast(),
                std::mem::size_of_val(&limits) as u32,
            )?;
            Ok(job)
        }
    }

    pub(super) fn attach(self, pid: u32) -> Result<Self> {
        // 调用方仍持有刚启动的子进程。分配完成后无需保留额外的进程句柄。
        unsafe {
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)?;
            let _owner = OwnedHandle::from_raw_handle(process.0);
            AssignProcessToJobObject(HANDLE(self.0.as_raw_handle()), process)?;
        }
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        env, fs,
        os::windows::process::CommandExt,
        path::Path,
        process::{Child, Command},
        thread,
        time::{Duration, Instant},
    };
    use windows::Win32::{
        Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::Threading::{WaitForSingleObject, CREATE_NO_WINDOW, PROCESS_SYNCHRONIZE},
    };

    fn spawn_fixture(root: &Path, role: &str) -> Child {
        Command::new(env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "backend_job::tests::process_fixture",
            ])
            .env("TABKEEP_TEST_JOB_ROOT", root)
            .env("TABKEEP_TEST_JOB_ROLE", role)
            .creation_flags(CREATE_NO_WINDOW.0)
            .spawn()
            .unwrap()
    }

    fn wait_for(path: &Path) {
        let until = Instant::now() + Duration::from_secs(15);
        while !path.exists() {
            assert!(Instant::now() < until, "等待超时: {path:?}");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    #[ignore = "仅由进程树测试启动"]
    fn process_fixture() {
        let Some(root) = env::var_os("TABKEEP_TEST_JOB_ROOT") else {
            return;
        };
        let root = Path::new(&root);
        match env::var("TABKEEP_TEST_JOB_ROLE").unwrap().as_str() {
            "owner" => {
                let job = BackendJob::new().unwrap();
                let mut worker = spawn_fixture(root, "worker");
                let job = job.attach(worker.id()).unwrap();
                fs::write(root.join("attached"), []).unwrap();
                wait_for(&root.join("close"));
                drop(job);
                worker.wait().unwrap();
            }
            "worker" => {
                wait_for(&root.join("attached"));
                let mut leaf = spawn_fixture(root, "leaf");
                fs::write(
                    root.join("pids"),
                    format!("{} {}", std::process::id(), leaf.id()),
                )
                .unwrap();
                fs::write(root.join("ready"), []).unwrap();
                leaf.wait().unwrap();
            }
            "leaf" => thread::sleep(Duration::from_secs(20)),
            _ => unreachable!(),
        }
    }

    fn check_tree(abrupt: bool) {
        let root = env::temp_dir().join(format!("tabkeep-job-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let mut owner = spawn_fixture(&root, "owner");
        wait_for(&root.join("ready"));
        // 保持进程句柄，避免通过 PID 重新查询时把退出和编号复用混为一谈。
        let processes: Vec<_> = fs::read_to_string(root.join("pids"))
            .unwrap()
            .split_whitespace()
            .map(|pid| unsafe {
                let handle = OpenProcess(PROCESS_SYNCHRONIZE, false, pid.parse().unwrap()).unwrap();
                let process = OwnedHandle::from_raw_handle(handle.0);
                assert_eq!(WaitForSingleObject(handle, 0), WAIT_TIMEOUT);
                process
            })
            .collect();
        assert_eq!(processes.len(), 2);
        if abrupt {
            owner.kill().unwrap();
        } else {
            fs::write(root.join("close"), []).unwrap();
        }
        for process in processes {
            let result = unsafe { WaitForSingleObject(HANDLE(process.as_raw_handle()), 5000) };
            assert_eq!(result, WAIT_OBJECT_0);
        }
        assert_eq!(owner.wait().unwrap().success(), !abrupt);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn closing_job_reaps_backend_and_descendant() {
        check_tree(false);
    }

    #[test]
    fn losing_owner_reaps_backend_and_descendant() {
        check_tree(true);
    }
}
