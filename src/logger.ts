import * as fs from 'fs';
import * as path from 'path';

export class Logger {
    private logDir: string;
    private errorLogPath: string;
    private infoLogPath: string;

    constructor(baseDir: string) {
        this.logDir = path.join(baseDir, 'logs');
        this.ensureLogDirectory();
        
        const date = new Date().toISOString().split('T')[0];
        this.errorLogPath = path.join(this.logDir, `error-${date}.log`);
        this.infoLogPath = path.join(this.logDir, `info-${date}.log`);
    }

    private ensureLogDirectory() {
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }
    }

    private formatMessage(level: string, message: string, error?: any): string {
        const timestamp = new Date().toISOString();
        let formattedMessage = `[${timestamp}] [${level}] ${message}`;
        
        if (error) {
            if (error instanceof Error) {
                formattedMessage += `\nError: ${error.message}\nStack: ${error.stack}`;
            } else {
                formattedMessage += `\nError: ${JSON.stringify(error)}`;
            }
        }
        
        return formattedMessage + '\n';
    }

    private writeToLog(filePath: string, message: string) {
        fs.appendFileSync(filePath, message, 'utf8');
    }

    info(message: string) {
        const formattedMessage = this.formatMessage('INFO', message);
        console.log(formattedMessage.trim());
        this.writeToLog(this.infoLogPath, formattedMessage);
    }

    error(message: string, error?: any) {
        const formattedMessage = this.formatMessage('ERROR', message, error);
        console.error(formattedMessage.trim());
        this.writeToLog(this.errorLogPath, formattedMessage);
    }

    warn(message: string, error?: any) {
        const formattedMessage = this.formatMessage('WARN', message, error);
        console.warn(formattedMessage.trim());
        this.writeToLog(this.infoLogPath, formattedMessage);
    }

    debug(message: string) {
        if (process.env.NODE_ENV === 'development') {
            const formattedMessage = this.formatMessage('DEBUG', message);
            console.debug(formattedMessage.trim());
            this.writeToLog(this.infoLogPath, formattedMessage);
        }
    }
}
