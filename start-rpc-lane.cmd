@echo off
rem Sniper RPC lane on 127.0.0.1:8547 (drpc ^> official ^> publicnode). Start before the dashboard.
cd /d %~dp0
node tools\rpc-lane.mjs 8547
