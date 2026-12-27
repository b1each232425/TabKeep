use std::path::PathBuf;

#[derive(Clone)]
pub(super) enum BackendStartup {
    Idle,
    Starting(PathBuf),
    Failed(&'static str),
}

impl BackendStartup {
    pub fn starting(&self) -> bool {
        matches!(self, Self::Starting(_))
    }

    pub fn upgrading(&self) -> bool {
        // 只认正在启动的进程所用的升级标记。异常退出留下的标记不能掩盖启动失败。
        matches!(self, Self::Starting(marker) if marker.is_file())
    }

    pub fn issue(&self) -> Option<&'static str> {
        match self {
            Self::Failed(message) => Some(message),
            _ => None,
        }
    }

    pub fn terminated(&mut self, code: Option<i32>) {
        if code == Some(72) {
            *self = Self::Failed("本地数据检查失败，已停止启动。请检查磁盘空间、数据目录和启动日志，关闭其他实例后重试。");
        } else if self.starting() {
            *self = Self::Failed("本机服务在启动时退出，请检查启动日志并重启 TabKeep。");
        }
    }

    pub fn finish_waiting(&mut self) {
        // 在途的探测结果可能晚于进程退出事件到达。
        if self.starting() {
            *self = Self::Idle;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn upgrading_only_while_marker_exists_and_service_is_starting() {
        let marker = std::env::temp_dir().join(format!("tabkeep-upgrade-{}", uuid::Uuid::new_v4()));
        let mut phase = BackendStartup::Starting(marker.clone());
        assert!(phase.starting() && !phase.upgrading());
        fs::write(&marker, b"{}").unwrap();
        assert!(phase.upgrading());
        assert!(phase.issue().is_none());
        let mut interrupted = phase.clone();
        interrupted.terminated(Some(72));
        interrupted.finish_waiting();
        assert!(!interrupted.starting() && !interrupted.upgrading());
        assert!(interrupted.issue().unwrap().contains("本地数据检查失败"));
        fs::remove_file(marker).unwrap();
        assert!(phase.starting() && !phase.upgrading());
        phase.finish_waiting();
        assert!(!phase.starting() && !phase.upgrading() && phase.issue().is_none());
    }

    #[test]
    fn unexpected_exit_while_starting_is_not_an_indefinite_wait() {
        let mut phase = BackendStartup::Starting(PathBuf::new());
        phase.terminated(Some(1));
        phase.finish_waiting();
        assert!(!phase.starting());
        assert!(phase.issue().unwrap().contains("启动时退出"));
    }
}
